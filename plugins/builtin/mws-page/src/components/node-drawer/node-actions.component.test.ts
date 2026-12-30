import {signal} from '@angular/core';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import {BackendError, type OverlayOpenOptions} from '@mndw/sdk';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {REBOOT_WAIT_LIMIT_MS} from '../../domain/mws/connection-state';
import type {MwsClient, MwsNode} from '../../domain/mws/mws.types';
import {type ExtraFeaturesAvailability, MwsDataService} from '../../services/mws-data.service';
import {type MwsRebootResult, type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {OVERLAY, RCI_MANAGER, TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import {NodeActionsComponent} from './node-actions.component';

const client = (name: string): MwsClient => ({
  mac: `aa:00:00:00:00:${name.length.toString(16).padStart(2, '0')}`,
  name,
  registered: true,
  ip: null,
  uptime: null,
  lastSeen: null,
  wired: false,
  active: true,
});

const makeNode = (overrides: Partial<MwsNode> = {}): MwsNode => ({
  id: '02:7d:4a:91:c3:21',
  cid: 'cid-ext',
  name: 'Hall extender',
  model: 'Buddy 6',
  ip: null,
  mac: '02:7d:4a:91:c3:21',
  isController: false,
  isOnline: true,
  fw: null,
  fwAvailable: null,
  system: null,
  backhaul: null,
  parent: null,
  children: [],
  clients: [client('Phone'), client('Laptop')],
  dualBand: false,
  hwId: null,
  ports: [],
  fwUpdateAvailable: false,
  fwUpdateSandboxes: [],
  wirelessBands: [],
  deviceErrors: [],
  deleted: false,
  capabilities: {},
  hasModem: false,
  ...overrides,
});

const writeResult = (steps: Array<[string, boolean, string?]>): MwsWriteResult => ({
  ok: steps.every(([, ok]) => ok),
  steps: steps.map(([step, ok, message]) => ({
    step,
    ok,
    status: message === undefined ? [] : [{status: 'error', code: '1', ident: 'x', message}],
  })),
});

describe('NodeActionsComponent', () => {
  let testI18n: TestI18n;
  let availability: ReturnType<typeof signal<ExtraFeaturesAvailability>>;
  let roots: MwsNode[];
  let confirm: ReturnType<typeof vi.fn>;
  let open: ReturnType<typeof vi.fn>;
  let rebootNode: ReturnType<typeof vi.fn>;
  let removeExtender: ReturnType<typeof vi.fn>;
  let refreshNow: ReturnType<typeof vi.fn>;
  let query: ReturnType<typeof vi.fn>;
  let dialogs: Array<{target: HTMLElement; options: OverlayOpenOptions<unknown>}>;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    testI18n = createTestI18n(enCatalog);
    availability = signal<ExtraFeaturesAvailability>('active');
    confirm = vi.fn(() => Promise.resolve(true));
    rebootNode = vi.fn((): Promise<MwsRebootResult> => Promise.resolve({kind: 'started', result: writeResult([])}));
    removeExtender = vi.fn(() => Promise.resolve(writeResult([['remove-member', true], ['save', true]])));
    refreshNow = vi.fn();
    query = vi.fn(() => Promise.resolve([[]]));
    dialogs = [];

    const controller = makeNode({id: 'ctl', mac: 'ctl', isController: true, cid: null, clients: []});
    const extender = makeNode();

    extender.parent = {type: 'wireless', node: controller};

    controller.children.push({type: 'wireless', node: extender});

    roots = [controller];

    // The host's modal is replaced by a layer that mounts the real dialog into a div and answers when the dialog
    // closes it, so the opener, the dialog and this component run together.
    open = vi.fn((options: OverlayOpenOptions<unknown>) => {
      const target = document.createElement('div');
      let finish: (event: {reason: string; result?: unknown}) => void = () => undefined;
      const closed = new Promise<{reason: string; result?: unknown}>((resolve) => {
        finish = resolve;
      });
      const layer = {
        signal: new AbortController().signal,
        setCleanup: vi.fn(),
        close: vi.fn((result?: unknown, reason = 'api') => finish({reason, result})),
      };

      document.body.append(target);
      options.mount(target, layer as never, layer.signal);
      dialogs.push({target, options});

      return {closed};
    });

    await TestBed.configureTestingModule({
      imports: [NodeActionsComponent],
      providers: [
        {provide: TRANSLATOR, useValue: testI18n},
        {provide: OVERLAY, useValue: {confirm, open}},
        {provide: RCI_MANAGER, useValue: {query}},
        {provide: MwsWriteService, useValue: {rebootNode, removeExtender}},
        {provide: MwsDataService, useValue: {
          extraFeaturesAvailability: availability,
          roots: () => roots,
          refreshNow,
        }},
      ],
    }).compileComponents();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
    TestBed.resetTestingModule();
  });

  function render(node: MwsNode = makeNode(), inputs: {busy?: boolean; hasFixedIp?: boolean} = {}) {
    const fixture = TestBed.createComponent(NodeActionsComponent);
    const removed = vi.fn();

    fixture.componentInstance.removed.subscribe(removed);
    fixture.componentRef.setInput('node', node);
    fixture.componentRef.setInput('busy', inputs.busy ?? false);
    fixture.componentRef.setInput('hasFixedIp', inputs.hasFixedIp ?? false);
    fixture.detectChanges();

    return {fixture, removed};
  }

  const button = (fixture: ComponentFixture<unknown>, action: string): HTMLElement & {disabled: boolean} =>
    fixture.nativeElement.querySelector(`[data-action="${action}"]`);
  const text = (fixture: ComponentFixture<unknown>, selector: string): string | null =>
    fixture.nativeElement.querySelector(selector)?.textContent?.trim() ?? null;

  async function click(fixture: ComponentFixture<unknown>, action: string): Promise<void> {
    button(fixture, action).click();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  describe('disabled states', () => {
    it.each([
      ['online and idle', makeNode(), {}, false, null],
      ['extra features off', makeNode(), {off: true}, true, 'Reboot needs extra features.'],
      ['offline', makeNode({isOnline: false}), {}, true, 'The extender is offline.'],
      ['a settings save running', makeNode(), {busy: true}, true, null],
      ['being removed', makeNode({deleted: true}), {}, true, null],
      ['no cid', makeNode({cid: null}), {}, true, null],
    ])('%s', (_name, node, options: {off?: boolean; busy?: boolean}, rebootOff, hint) => {
      availability.set(options.off === true ? 'unavailable' : 'active');

      const {fixture} = render(node, {busy: options.busy});

      expect(button(fixture, 'reboot').disabled).toBe(rebootOff);
      expect(text(fixture, '[data-hint="reboot"]')).toBe(hint);
      expect(button(fixture, 'remove').disabled).toBe(node.deleted || options.busy === true);
    });

    it('allows removing an offline extender', () => {
      const {fixture} = render(makeNode({isOnline: false}));

      expect(button(fixture, 'remove').disabled).toBe(false);
    });
  });

  describe('reboot', () => {
    const REBOOT_TEXT = 'Hall extender will restart and be offline for a few minutes.';

    it.each<[string, string[], string[], string]>([
      [
        'two clients',
        ['Phone', 'Laptop'],
        [],
        `${REBOOT_TEXT} Clients that will lose connection: 2 (Phone, Laptop).`,
      ],
      [
        'seven clients: five names and the rest counted',
        ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'],
        [],
        `${REBOOT_TEXT} Clients that will lose connection: 7 (C1, C2, C3, C4, C5, and 2 more).`,
      ],
      [
        'clients and extenders behind it',
        ['Phone'],
        ['Garage', 'Attic'],
        `${REBOOT_TEXT} Clients that will lose connection: 1 (Phone). `
        + 'Extenders connected through it will lose connection too, and may reconnect through another node: '
        + 'Garage, Attic.',
      ],
      ['nobody connected', [], [], `${REBOOT_TEXT} No clients are connected to it now.`],
    ])('confirms with the impact lines: %s', async (_name, clients, extenders, expected) => {
      const extender = roots[0].children[0].node;

      extender.clients = clients.map(client);

      for (const name of extenders) {
        extender.children.push({type: 'wireless', node: makeNode({id: name, mac: name, name, clients: []})});
      }

      const {fixture} = render();

      await click(fixture, 'reboot');

      expect(confirm.mock.calls[0][0]).toMatchObject({
        title: 'Reboot Hall extender?',
        message: expected,
        confirmLabel: 'Reboot',
      });
    });

    it('sends nothing when the user cancels the confirm', async () => {
      confirm.mockResolvedValueOnce(false);

      const {fixture} = render();

      await click(fixture, 'reboot');

      expect(rebootNode).not.toHaveBeenCalled();
      expect(button(fixture, 'reboot').disabled).toBe(false);
    });

    it('sends the cid, then shows Rebooting… until the node has gone offline and come back', async () => {
      const {fixture} = render();

      await click(fixture, 'reboot');

      expect(rebootNode).toHaveBeenCalledExactlyOnceWith('cid-ext');
      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Rebooting…');
      expect(button(fixture, 'reboot').disabled).toBe(true);
      expect(text(fixture, '[data-notice="reboot"]')).toBe(
        'Reboot started. The extender will be back in a few minutes; remote control returns by itself.',
      );

      fixture.componentRef.setInput('node', makeNode());
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Rebooting…');

      fixture.componentRef.setInput('node', makeNode({isOnline: false}));
      fixture.detectChanges();
      fixture.componentRef.setInput('node', makeNode());
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Reboot');
      expect(button(fixture, 'reboot').disabled).toBe(false);
      expect(text(fixture, '[data-notice="reboot"]')).toBeNull();
    });

    it('shows Rebooting… for a reboot only mwsd knows about, and sends nothing on a click', async () => {
      const {fixture} = render(makeNode({isOnline: false, connectionState: 'rebooting'}));

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Rebooting…');
      expect(button(fixture, 'reboot').disabled).toBe(true);
      expect(text(fixture, '[data-hint="reboot"]')).toBeNull();

      await click(fixture, 'reboot');

      expect(confirm).not.toHaveBeenCalled();
      expect(rebootNode).not.toHaveBeenCalled();

      fixture.componentRef.setInput('node', makeNode());
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Reboot');
      expect(button(fixture, 'reboot').disabled).toBe(false);
    });

    it('keeps the reboot-started text for a reboot only mwsd knows about, until mwsd stops reporting it', () => {
      const started = 'Reboot started. The extender will be back in a few minutes; remote control returns by itself.';
      const {fixture} = render(makeNode({isOnline: false, connectionState: 'rebooting'}));

      expect(text(fixture, '[data-notice="reboot"]')).toBe(started);

      fixture.componentRef.setInput('node', makeNode({isOnline: false, connectionState: 'rebooting'}));
      fixture.detectChanges();

      expect(text(fixture, '[data-notice="reboot"]')).toBe(started);

      fixture.componentRef.setInput('node', makeNode());
      fixture.detectChanges();

      expect(text(fixture, '[data-notice="reboot"]')).toBeNull();
    });

    it('lets a stronger notice of its own win over the reboot-started text that mwsd keeps', async () => {
      rebootNode.mockResolvedValue({kind: 'unconfirmed'});

      const {fixture} = render();

      await click(fixture, 'reboot');

      fixture.componentRef.setInput('node', makeNode({isOnline: false, connectionState: 'rebooting'}));
      fixture.detectChanges();

      expect(text(fixture, '[data-notice="reboot"]')).toBe(
        'The extender did not confirm the reboot. It may be restarting; check its status in a minute.',
      );
    });

    it('stops waiting when the node leaves the rebooting state, though it was never listed offline', async () => {
      const {fixture} = render();

      await click(fixture, 'reboot');

      fixture.componentRef.setInput('node', makeNode({connectionState: 'rebooting'}));
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Rebooting…');

      fixture.componentRef.setInput('node', makeNode());
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Reboot');
      expect(button(fixture, 'reboot').disabled).toBe(false);
      expect(text(fixture, '[data-notice="reboot"]')).toBeNull();
    });

    it('keeps waiting while a failed poll has cleared the state of the node', async () => {
      const {fixture} = render();

      await click(fixture, 'reboot');

      fixture.componentRef.setInput('node', makeNode({connectionState: 'rebooting'}));
      fixture.detectChanges();

      availability.set('limited');
      fixture.componentRef.setInput('node', makeNode());
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Rebooting…');
      expect(text(fixture, '[data-notice="reboot"]')).not.toBeNull();
    });

    it('stops waiting after five minutes when the poll never saw the node go offline', async () => {
      vi.useFakeTimers();

      const {fixture} = render();

      button(fixture, 'reboot').click();
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Rebooting…');

      await vi.advanceTimersByTimeAsync(REBOOT_WAIT_LIMIT_MS);
      fixture.detectChanges();

      expect(button(fixture, 'reboot').textContent?.trim()).toBe('Reboot');
      expect(text(fixture, '[data-notice="reboot"]')).toBeNull();
    });

    it.each<[string, MwsRebootResult, string, string]>([
      ['a reboot already under way', {kind: 'in-progress'}, 'status', 'A reboot was started less than a minute ago.'],
      [
        'no confirmation',
        {kind: 'unconfirmed'},
        'status',
        'The extender did not confirm the reboot. It may be restarting; check its status in a minute.',
      ],
      [
        'no session to the extender',
        {kind: 'session-unavailable'},
        'alert',
        'Could not reboot the extender. Remote control is disconnected.',
      ],
      [
        'no write grant',
        {kind: 'not-permitted'},
        'alert',
        'Could not reboot the extender. Grant the plugin the required capability in settings.',
      ],
      [
        'a failure with mwsd text that is not shown',
        {kind: 'failed', message: 'internal: dial tcp'},
        'alert',
        'Could not reboot the extender.',
      ],
      [
        'a device refusal with its own message',
        {kind: 'rejected', result: writeResult([['reboot', false, 'not allowed']])},
        'alert',
        'Could not reboot the extender. not allowed',
      ],
      [
        'a device refusal with no steps',
        {kind: 'rejected', result: {ok: false} as unknown as MwsWriteResult},
        'alert',
        'Could not reboot the extender.',
      ],
    ])('%s ends the attempt with its text', async (_name, outcome, role, expected) => {
      rebootNode.mockResolvedValueOnce(outcome);

      const {fixture} = render();

      await click(fixture, 'reboot');

      const notice: HTMLElement = fixture.nativeElement.querySelector('[data-notice="reboot"]');

      expect(text(fixture, '[data-notice="reboot"]')).toBe(expected);
      expect(role === 'alert' ? notice.getAttribute('role') : notice.closest('[role="status"]')?.getAttribute('role'))
        .toBe(role);
      expect(button(fixture, 'reboot').disabled).toBe(false);
    });

    it.each<[string, () => Error, string]>([
      ['a timeout', () => new BackendError('timeout', 'REQUEST_TIMEOUT'), 'did not confirm the reboot'],
      ['a bad gateway answer', () => new BackendError('gateway', 'BAD_GATEWAY'), 'did not confirm the reboot'],
      ['an unreadable answer', () => new BackendError('invalid', 'INVALID_RESPONSE'), 'did not confirm the reboot'],
      ['a dropped connection', () => new TypeError('Failed to fetch'), 'did not confirm the reboot'],
      ['a blocked backend', () => new BackendError('blocked', 'BACKEND_BLOCKED'), 'Could not reboot the extender.'],
      [
        'a backend that is not approved',
        () => new BackendError('no', 'NOT_APPROVED'),
        'Could not reboot the extender.',
      ],
      [
        'the service refusing before it sends',
        () => new Error('mws-page write backend is unavailable'),
        'Could not reboot the extender.',
      ],
    ])('after %s, tells whether the reboot may have started', async (_name, error, expected) => {
      rebootNode.mockRejectedValueOnce(error());

      const {fixture} = render();

      await click(fixture, 'reboot');

      expect(text(fixture, '[data-notice="reboot"]')).toContain(expected);
    });

    it('keeps a status region in the page while there is nothing to say', () => {
      const {fixture} = render();

      expect(fixture.nativeElement.querySelector('[role="status"]')?.textContent?.trim()).toBe('');
    });

    it.each(['reboot', 'remove'])('moves focus to the section heading after a confirmed %s', async (action) => {
      vi.useFakeTimers();

      const {fixture} = render();

      document.body.append(fixture.nativeElement);

      if (action === 'reboot') {
        button(fixture, 'reboot').click();
      } else {
        button(fixture, 'remove').click();
        await vi.advanceTimersByTimeAsync(0);
        (dialogs[0].target.querySelector('[data-action="confirm"]') as HTMLElement).click();
      }

      await vi.advanceTimersByTimeAsync(1);

      expect(document.activeElement).toBe(fixture.nativeElement.querySelector('h4'));
    });
  });

  describe('remove', () => {
    async function chooseInDialog(
      fixture: ComponentFixture<unknown>,
      choose: (dialog: HTMLElement) => void,
      action: 'confirm' | 'cancel' = 'confirm',
    ): Promise<void> {
      button(fixture, 'remove').click();
      await fixture.whenStable();

      const {target} = dialogs[0];

      choose(target);
      (target.querySelector(`[data-action="${action}"]`) as HTMLElement).click();
      await settle(fixture);
    }

    const check = (dialog: HTMLElement, field: string): void => {
      const box = dialog.querySelector(`[data-field="${field}"]`) as HTMLElement & {checked: boolean};

      box.checked = true;

      box.dispatchEvent(new Event('change'));
    };

    it('opens the remove form with the impact and the fixed-IP option', async () => {
      const {fixture} = render(makeNode(), {hasFixedIp: true});

      button(fixture, 'remove').click();
      await fixture.whenStable();

      const {target, options} = dialogs[0];

      expect(options.title).toBe('Remove Hall extender?');
      expect(target.querySelector('[data-field="release-ip"]')).not.toBeNull();
      expect(target.querySelector('[data-section="impact"]')?.textContent).toContain('Phone');
    });

    it('removes with exactly the chosen options, closes through removed, and refreshes the map', async () => {
      const {fixture, removed} = render(makeNode(), {hasFixedIp: true});

      await chooseInDialog(fixture, (dialog) => check(dialog, 'forget-name'));

      expect(removeExtender).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({mac: '02:7d:4a:91:c3:21'}),
        {forgetName: true, releaseIp: true, hasFixedIp: true},
      );
      expect(removed).toHaveBeenCalledOnce();
      expect(refreshNow).toHaveBeenCalled();
    });

    it('sends nothing when the form is cancelled', async () => {
      const {fixture, removed} = render();

      await chooseInDialog(fixture, () => undefined, 'cancel');

      expect(removeExtender).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
      expect(button(fixture, 'remove').disabled).toBe(false);
    });

    it('treats the extender as removed when only a clean-up step failed', async () => {
      removeExtender.mockResolvedValueOnce(writeResult([['remove-member', true], ['forget-name', false, 'busy']]));

      const {fixture, removed} = render();

      await chooseInDialog(fixture, () => undefined);

      expect(removed).toHaveBeenCalledOnce();
    });

    it.each<[string, () => Promise<unknown>, string]>([
      [
        'a refused member removal, with the device message',
        () => Promise.resolve(writeResult([['remove-member', false, 'not a member']])),
        'Could not remove the extender. not a member',
      ],
      ['a result without steps', () => Promise.resolve({ok: false}), 'Could not remove the extender.'],
      [
        'a thrown error, whose text is not shown',
        () => Promise.reject(new Error('rci down')),
        'Could not remove the extender.',
      ],
    ])('keeps the drawer open after %s', async (_name, outcome, expected) => {
      removeExtender.mockImplementationOnce(outcome);

      const {fixture, removed} = render();

      await chooseInDialog(fixture, () => undefined);

      expect(text(fixture, '[data-notice="remove"]')).toBe(expected);
      expect(removed).not.toHaveBeenCalled();
      expect(button(fixture, 'remove').disabled).toBe(false);
    });
  });
});
