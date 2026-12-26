import '@angular/compiler';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {NodeImpact} from '../../domain/mws/node-impact';
import {RCI_MANAGER, TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import {NodeRemoveDialogComponent, type NodeRemoveTarget, type RemoveDecision} from './node-remove-dialog.component';

const target = (overrides: Partial<NodeRemoveTarget> = {}): NodeRemoveTarget => ({
  name: 'Hall extender',
  model: 'Buddy 6 (KN-3411)',
  isOnline: true,
  cid: 'cid-1',
  ...overrides,
});

const impact = (clients: number, extenders: string[] = []): NodeImpact => ({
  clients: Array.from({length: clients}, (_, index) => ({mac: `aa:${index}`, name: `Client ${index + 1}`})),
  extenders: extenders.map((name) => ({id: name, name, clientCount: 0})),
});

describe('NodeRemoveDialogComponent', () => {
  let query: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    query = vi.fn(() => Promise.resolve([[]]));

    await TestBed.configureTestingModule({
      imports: [NodeRemoveDialogComponent],
      providers: [
        {provide: TRANSLATOR, useValue: createTestI18n(enCatalog)},
        {provide: RCI_MANAGER, useValue: {query}},
      ],
    }).compileComponents();
  });

  async function render(
    inputs: {node?: NodeRemoveTarget; impact?: NodeImpact; hasFixedIp?: boolean} = {},
  ): Promise<{fixture: ComponentFixture<NodeRemoveDialogComponent>; decisions: Array<RemoveDecision | null>}> {
    const fixture = TestBed.createComponent(NodeRemoveDialogComponent);
    const decisions: Array<RemoveDecision | null> = [];

    fixture.componentInstance.decided.subscribe((decision) => decisions.push(decision));
    fixture.componentRef.setInput('node', inputs.node ?? target());
    fixture.componentRef.setInput('impact', inputs.impact ?? impact(0));
    fixture.componentRef.setInput('hasFixedIp', inputs.hasFixedIp ?? false);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return {fixture, decisions};
  }

  const line = (fixture: ComponentFixture<unknown>, name: string): string | null =>
    fixture.nativeElement.querySelector(`[data-line="${name}"]`)?.textContent?.trim() ?? null;
  const field = (
    fixture: ComponentFixture<unknown>,
    name: string,
  ): (HTMLElement & {checked: boolean; disabled: boolean}) | null =>
    fixture.nativeElement.querySelector(`[data-field="${name}"]`);
  const choose = (fixture: ComponentFixture<unknown>, name: string): void => {
    const box = field(fixture, name);

    if (box === null) {
      throw new Error(`no ${name} box`);
    }

    box.checked = true;

    box.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };
  const press = (fixture: ComponentFixture<unknown>, action: string): void => {
    (fixture.nativeElement.querySelector(`[data-action="${action}"]`) as HTMLElement).click();
  };

  it('names the extender and its model, and warns about an offline one only', async () => {
    const online = await render();

    expect(line(online.fixture, 'message')).toContain('Hall extender (Buddy 6 (KN-3411)) will leave the Wi-Fi System');
    expect(line(online.fixture, 'offline')).toBeNull();

    const offline = await render({node: target({isOnline: false, model: null})});

    expect(line(offline.fixture, 'offline')).toContain('may need a manual factory reset');
    expect(line(offline.fixture, 'message')).toContain('Hall extender (Unknown)');
  });

  it('lists up to five clients, counts the rest, and names the extenders behind it', async () => {
    const {fixture} = await render({impact: impact(7, ['Garage', 'Attic'])});
    const names = [...fixture.nativeElement.querySelectorAll('.remove-impact li')].map((item: Element) =>
      item.textContent?.trim()
    );

    expect(fixture.nativeElement.querySelector('.remove-impact p')?.textContent).toBe(
      'Clients that will lose connection: 7',
    );
    expect(names).toEqual(['Client 1', 'Client 2', 'Client 3', 'Client 4', 'Client 5', 'and 2 more']);
    expect(line(fixture, 'extenders')).toContain('may reconnect through another node: Garage, Attic');
    expect(line(fixture, 'none')).toBeNull();
  });

  it('says that no one is connected when nobody is affected', async () => {
    const {fixture} = await render();

    expect(line(fixture, 'none')).toBe('No clients are connected to it now.');
  });

  describe('clients allowed on this node only', () => {
    it('counts the clients allowed on this node only, once each, and not one that is also allowed elsewhere', async () => {
      query.mockResolvedValueOnce([[
        {mac: '02:AA:00:00:00:01', cid: 'cid-1'},
        {mac: '02:aa:00:00:00:01', cid: 'cid-1'},
        {mac: '02:aa:00:00:00:02', cid: 'cid-1'},
        {mac: '02:aa:00:00:00:03', cid: 'cid-2'},
        {mac: '02:aa:00:00:00:04', cid: 'cid-1'},
        {mac: '02:aa:00:00:00:04', cid: 'cid-2'},
      ]]);

      const {fixture} = await render();

      expect(query).toHaveBeenCalledWith([{path: 'show.sc.mws.zone'}], expect.anything());
      expect(line(fixture, 'unpin')).toBe(
        'Clients allowed to connect only to this node: 2. They will be allowed on all nodes again.',
      );
    });

    it.each([
      ['no entry for this node', () => query.mockResolvedValueOnce([[{mac: '02:aa:00:00:00:03', cid: 'cid-2'}]])],
      ['a refused read', () => query.mockResolvedValueOnce([{status: [{status: 'error', message: 'no'}]}])],
      ['a failed read', () => query.mockRejectedValueOnce(new Error('offline'))],
      ['an entry the parser rejects', () => query.mockResolvedValueOnce([[{mac: 'bad', cid: 'cid-1'}]])],
    ])('leaves the line out after %s', async (_name, arrange) => {
      arrange();

      const {fixture} = await render();

      expect(line(fixture, 'unpin')).toBeNull();
    });

    it('reads nothing for an extender without a cid', async () => {
      const {fixture} = await render({node: target({cid: null})});

      expect(query).not.toHaveBeenCalled();
      expect(line(fixture, 'unpin')).toBeNull();
    });
  });

  describe('related actions', () => {
    it('offers the IP release only for an extender with a fixed IP', async () => {
      expect(field((await render()).fixture, 'release-ip')).toBeNull();
      expect(field((await render({hasFixedIp: true})).fixture, 'release-ip')).not.toBeNull();
    });

    it('ticks and locks the IP release with the registration, as the native dialog does', async () => {
      const {fixture, decisions} = await render({hasFixedIp: true});

      choose(fixture, 'forget-name');

      expect(field(fixture, 'release-ip')?.checked).toBe(true);
      expect(field(fixture, 'release-ip')?.disabled).toBe(true);

      press(fixture, 'confirm');

      expect(decisions).toEqual([{forgetName: true, releaseIp: true}]);
    });

    it('starts with both unchecked, and Cancel answers null', async () => {
      const first = await render({hasFixedIp: true});

      press(first.fixture, 'confirm');
      expect(first.decisions).toEqual([{forgetName: false, releaseIp: false}]);

      const second = await render();

      press(second.fixture, 'cancel');
      expect(second.decisions).toEqual([null]);
    });

    it('never asks for an IP release when the extender has no fixed IP', async () => {
      const {fixture, decisions} = await render();

      choose(fixture, 'forget-name');
      press(fixture, 'confirm');

      expect(decisions).toEqual([{forgetName: true, releaseIp: false}]);
    });
  });

  it('has Russian texts for every line it shows', async () => {
    TestBed.resetTestingModule();

    const i18n = createTestI18n(enCatalog);

    i18n.setLocale('ru', ruCatalog);
    await TestBed.configureTestingModule({
      imports: [NodeRemoveDialogComponent],
      providers: [{provide: TRANSLATOR, useValue: i18n}, {provide: RCI_MANAGER, useValue: {query}}],
    }).compileComponents();

    const {fixture} = await render({node: target({isOnline: false}), impact: impact(1, ['Гараж']), hasFixedIp: true});

    expect(fixture.nativeElement.textContent).toContain('Сопутствующие действия');
    expect(fixture.nativeElement.textContent).toContain('Клиенты, которые потеряют связь: 1');
  });
});
