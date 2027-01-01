// @vitest-environment happy-dom
import {
  type ClientApplyResult,
  type ClientChange,
  type ClientIssue,
  type ClientSettings,
  ClientWriteError,
  type ClientWriteErrorCode,
  ClientsReadError,
  type OverlayConfirmOptions,
  type PluginClients,
} from '@mndw/sdk';
import {
  type TestClientsOptions,
  type TestPluginContext,
  createTestI18n,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type App as VueApp, createApp, nextTick} from 'vue';
import enCatalog from '../../i18n/en.json';
import type {ClientRecord} from '../services/clients.js';
import ClientSettingsDialog from './ClientSettingsDialog.vue';

const MAC = '02:7d:4a:91:c3:43';
const NOT_SAVED = 'The changes work now but are not saved and will be lost when the device restarts.';
const NO_ANSWER = 'The device did not answer. The changes may have been applied: check them after the list refreshes.';
const SAVE_FAILED = 'Could not save client settings.';

type MndwInputHost = HTMLElement & {
  value: string;
  placeholder: string;
  maxlength: number | null;
  readonly: boolean;
};
type MndwButtonHost = HTMLElement & {disabled: boolean; updateComplete: Promise<unknown>};
type MndwFieldHost = HTMLElement & {label: string; error: string; updateComplete: Promise<unknown>};

interface MountOptions {
  client?: Partial<ClientRecord>;
  clients?: TestClientsOptions;
  confirm?: (options: OverlayConfirmOptions) => Promise<boolean>;
  wrap?: (clients: PluginClients) => PluginClients;
}

let host: HTMLElement;
let fixture: TestPluginContext | undefined;
let app: VueApp | null = null;
let confirm: ReturnType<typeof vi.fn<(options: OverlayConfirmOptions) => Promise<boolean>>>;
let close: ReturnType<typeof vi.fn>;
let saved: ReturnType<typeof vi.fn>;
let notify: ReturnType<typeof vi.fn<(tone: string, message: string) => void>>;
let warn: ReturnType<typeof vi.spyOn>;

function client(overrides: Partial<ClientRecord> = {}): ClientRecord {
  return {
    mac: MAC,
    displayName: 'Client A',
    hostname: 'client-a',
    ip: '192.168.1.46',
    link: 'up',
    active: true,
    connectionType: 'unknown',
    connection: null,
    uptime: null,
    lastSeen: null,
    traffic: null,
    remembered: null,
    ...overrides,
  };
}

function settings(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: MAC,
    name: 'Client A',
    fixedIp: null,
    lanNetworks: [
      {segment: 'Bridge0', description: 'Home', network: '192.168.1.0/24', address: '192.168.1.1'},
    ],
    wifi: null,
    readAt: 1,
    ...overrides,
  } as ClientSettings;
}

function mount(options: MountOptions = {}): void {
  host = document.createElement('div');

  document.body.append(host);

  const clientsOptions: TestClientsOptions = options.clients?.settings === undefined
    ? {...options.clients, settings: () => settings()}
    : options.clients;

  fixture = createTestPluginContext({device: {domain: {clients: clientsOptions}}});

  const source = {...(fixture.clients?.source as PluginClients)} as Record<string, unknown>;

  Reflect.deleteProperty(source, 'priorities');

  const clients = source as unknown as PluginClients;

  confirm = vi.fn(options.confirm ?? (() => Promise.resolve(true)));
  close = vi.fn();
  saved = vi.fn();
  notify = vi.fn();

  const translator = createTestI18n(enCatalog);

  app = createApp(
    ClientSettingsDialog,
    {
      client: client(options.client),
      clients: options.wrap === undefined ? clients : options.wrap(clients),
      translator,
      confirm,
      notify,
      close,
      saved,
      signal: new AbortController().signal,
    },
  );

  app.mount(host);
}

async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await Promise.resolve();
    await nextTick();

    const elements = [...host.querySelectorAll<HTMLElement & {updateComplete?: Promise<unknown>}>('*')];

    await Promise.all(
      elements
        .map((element) => element.updateComplete)
        .filter((value): value is Promise<unknown> => value !== undefined),
    );
  }
}

function inputs(): [MndwInputHost, MndwInputHost] {
  const found = [...host.querySelectorAll<MndwInputHost>('mndw-input')];

  if (found.length !== 2) {
    throw new Error(`expected two inputs, got ${found.length}`);
  }

  return [found[0], found[1]];
}

function setInput(input: MndwInputHost, value: string): void {
  input.value = value;

  input.dispatchEvent(new Event('input', {bubbles: true}));
}

function button(label: string): MndwButtonHost {
  const found = [...host.querySelectorAll<MndwButtonHost>('mndw-button')]
    .find((element) => element.textContent?.trim() === label);

  if (found === undefined) {
    throw new Error(`no button: ${label}`);
  }

  return found;
}

function buttonTexts(): string[] {
  return [...host.querySelectorAll<HTMLElement>('mndw-button')]
    .map((element) => element.textContent?.trim() ?? '');
}

function fields(): [MndwFieldHost, MndwFieldHost] {
  const found = [...host.querySelectorAll<MndwFieldHost>('mndw-field')];

  if (found.length !== 2) {
    throw new Error(`expected two fields, got ${found.length}`);
  }

  return [found[0], found[1]];
}

function fieldErrorText(field: MndwFieldHost): string {
  return field.querySelector('.mndw-field__error')?.textContent?.trim() ?? '';
}

function saveAriaDisabled(): string | null {
  return button('Save').getAttribute('aria-disabled');
}

function alerts(): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>('.client-settings__footer [role="alert"]')];
}

function withSave(save: PluginClients['save']): (clients: PluginClients) => PluginClients {
  return (clients) => ({...clients, save});
}

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  app?.unmount();

  app = null;

  fixture?.unmount();

  fixture = undefined;

  host?.remove();
  warn.mockRestore();
});

describe('loading', () => {
  it('shows the header and loading text, then the current name and fixed IP', async () => {
    let resolveSettings: (value: ClientSettings) => void = () => {};
    const pending = new Promise<ClientSettings>((resolve) => {
      resolveSettings = resolve;
    });

    mount({clients: {settings: () => pending}});
    await settle();

    expect(host.querySelector('.client-settings__name')?.textContent).toBe('Client A');
    expect(host.querySelector('.client-settings__identity')?.textContent).toContain(MAC);
    expect(host.querySelector('.client-settings__identity')?.textContent).toContain('192.168.1.46');
    expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('Loading current settings…');

    resolveSettings(settings({name: 'Laptop', fixedIp: '192.168.1.50'}));
    await settle();

    const [name, ip] = inputs();
    const [nameField, ipField] = fields();

    expect(name.value).toBe('Laptop');
    expect(ip.value).toBe('192.168.1.50');
    expect(name.placeholder).toBe('client-a');
    expect(name.maxlength).toBe(64);
    expect(nameField.label).toBe('Name');
    expect(ipField.label).toBe('Fixed IP address');
    expect(ipField.querySelector('.mndw-field__hint')?.textContent).toBe('Leave empty for no fixed IP.');
  });

  it('marks the heading for initial focus', async () => {
    mount();
    await settle();

    const marker = host.querySelector<HTMLElement>('[data-overlay-initial-focus]');

    expect(marker?.tagName).toBe('H3');
    expect(marker?.tabIndex).toBe(-1);
  });

  it('shows the load failure with Retry and loads on a retry', async () => {
    let calls = 0;

    mount({
      clients: {
        settings: () => {
          calls += 1;

          if (calls === 1) {
            throw new ClientsReadError('NO_ANSWER', 'offline');
          }

          return settings({name: 'Loaded'});
        },
      },
    });
    await settle();

    expect(host.querySelector('[role="alert"]')?.textContent?.trim()).toBe('Could not load client settings.');
    button('Retry').click();
    await settle();

    expect(inputs()[0].value).toBe('Loaded');
  });

  it('ignores settings answers and failures that arrive after closing', async () => {
    let resolveSettings: (value: ClientSettings) => void = () => {};
    const pending = new Promise<ClientSettings>((resolve) => {
      resolveSettings = resolve;
    });

    mount({clients: {settings: () => pending}});
    await settle();
    app?.unmount();

    app = null;

    resolveSettings(settings({name: 'Too late'}));
    await settle();
    expect(saved).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');

    let rejectSecond: (reason: unknown) => void = () => {};
    const second = new Promise<ClientSettings>((_resolve, reject) => {
      rejectSecond = reject;
    });

    fixture?.unmount();

    fixture = undefined;

    host.remove();
    mount({clients: {settings: () => second}});
    await settle();
    (app as VueApp | null)?.unmount();

    app = null;

    rejectSecond(new ClientsReadError('NO_ANSWER', 'offline'));
    await settle();
    expect(warn).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
  });
});

describe('fields and validation', () => {
  it('uses the issues clients.validate() returns and ties them to the field', async () => {
    const validate = vi.fn((): readonly ClientIssue[] => [{change: 0, code: 'NAME_INVALID'}]);

    mount({clients: {settings: () => settings(), validate}});
    await settle();
    setInput(inputs()[0], 'Changed');
    await settle();

    const [nameField] = fields();
    const nameInput = inputs()[0];

    expect(validate).toHaveBeenCalledWith(MAC, [{kind: 'name', name: 'Changed'}], settings());
    expect(fieldErrorText(nameField)).toBe('Name must be 64 characters or fewer.');
    expect(saveAriaDisabled()).toBe('true');
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(nameInput.getAttribute('aria-describedby')).toContain(
      nameField.querySelector('.mndw-field__error')?.id ?? '',
    );
  });

  it('shows the networks from IP_OUTSIDE_SEGMENTS under the fixed IP field', async () => {
    const validate = vi.fn((): readonly ClientIssue[] => [
      {change: 0, code: 'IP_OUTSIDE_SEGMENTS', networks: ['192.168.1.0/24', '192.168.2.0/24']},
    ]);

    mount({clients: {settings: () => settings(), validate}});
    await settle();
    setInput(inputs()[1], '10.0.0.5');
    await settle();

    const [, ipField] = fields();
    const ipInput = inputs()[1];

    expect(fieldErrorText(ipField))
      .toBe('Enter an IPv4 address in one of these networks: 192.168.1.0/24, 192.168.2.0/24.');
    expect(ipInput.getAttribute('aria-invalid')).toBe('true');
    expect(ipInput.getAttribute('aria-describedby')).toContain(ipField.querySelector('.mndw-field__error')?.id ?? '');
    expect(saveAriaDisabled()).toBe('true');
  });

  it('uses the settings networks for IP_INVALID and the unavailable text for no networks', async () => {
    const validate = vi.fn((): readonly ClientIssue[] => [{change: 0, code: 'IP_INVALID'}]);

    mount({clients: {settings: () => settings(), validate}});
    await settle();
    setInput(inputs()[1], 'not-an-ip');
    await settle();
    expect(fieldErrorText(fields()[1])).toBe('Enter an IPv4 address in one of these networks: 192.168.1.0/24.');

    app?.unmount();

    app = null;

    fixture?.unmount();
    host.remove();

    const emptyNetworks = vi.fn((): readonly ClientIssue[] => [
      {change: 0, code: 'IP_OUTSIDE_SEGMENTS', networks: []},
    ]);

    mount({
      clients: {settings: () => settings({lanNetworks: []}), validate: emptyNetworks},
    });
    await settle();
    setInput(inputs()[1], '192.168.1.70');
    await settle();
    expect(fieldErrorText(fields()[1])).toBe('Could not identify a bridge network for this client.');
  });

  it('shows an issue for the second field under that field only', async () => {
    const validate = vi.fn((): readonly ClientIssue[] => [{change: 1, code: 'IP_INVALID'}]);

    mount({clients: {settings: () => settings(), validate}});
    await settle();
    setInput(inputs()[0], 'Client B');
    setInput(inputs()[1], '192.168.1.70');
    await settle();

    const [nameField, ipField] = fields();

    expect(fieldErrorText(nameField)).toBe('');
    expect(fieldErrorText(ipField)).toBe('Enter an IPv4 address in one of these networks: 192.168.1.0/24.');
    expect(inputs()[0].getAttribute('aria-invalid')).toBeNull();
    expect(inputs()[1].getAttribute('aria-invalid')).toBe('true');
    expect(saveAriaDisabled()).toBe('true');
  });

  it('keeps Save inactive until a field changes and sends trimmed changed fields', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: 'Client B', fixedIp: '192.168.1.70'}),
      unconfirmed: [],
    }));

    mount({clients: {settings: () => settings(), apply}});
    await settle();
    expect(saveAriaDisabled()).toBe('true');

    setInput(inputs()[0], '  Client B  ');
    setInput(inputs()[1], ' 192.168.1.70 ');
    await settle();
    expect(saveAriaDisabled()).toBeNull();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(
      MAC,
      [
        {kind: 'name', name: 'Client B'},
        {kind: 'fixed-ip', ip: '192.168.1.70'},
      ],
    );
    expect(saved).toHaveBeenCalledOnce();
  });

  it('does not enable Save for a stored name with a trailing space', async () => {
    mount({clients: {settings: () => settings({name: 'TV '})}});
    await settle();

    expect(inputs()[0].value).toBe('TV ');
    expect(saveAriaDisabled()).toBe('true');
  });

  it('saves on Enter in a field', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: 'Client B'}),
      unconfirmed: [],
    }));

    mount({clients: {settings: () => settings(), apply}});
    await settle();

    const input = inputs()[0];

    setInput(input, 'Client B');
    await settle();
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    await settle();
    expect(apply).toHaveBeenCalledOnce();
  });

  it('offers the mndw-link Use current address when it differs and fills it', async () => {
    mount({clients: {settings: () => settings({fixedIp: null})}});
    await settle();

    const link = host.querySelector<HTMLButtonElement>('.client-settings__link');

    expect(link?.classList.contains('mndw-link')).toBe(true);
    expect(link?.textContent?.trim()).toBe('Use current address');
    link?.click();
    await settle();
    expect(inputs()[1].value).toBe('192.168.1.46');
    expect(host.textContent).not.toContain('Use current address');
  });

  it('hides Use current address when the client has no address or it is already filled', async () => {
    mount({clients: {settings: () => settings({fixedIp: '192.168.1.46'})}});
    await settle();
    expect(host.textContent).not.toContain('Use current address');

    app?.unmount();

    app = null;

    fixture?.unmount();
    host.remove();
    mount({client: {ip: null}, clients: {settings: () => settings({fixedIp: null})}});
    await settle();
    expect(host.textContent).not.toContain('Use current address');
  });
});

describe('clearing a name', () => {
  it('asks first with the accepted text and sends the name only after confirmation', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: null, fixedIp: '192.168.1.50'}),
      unconfirmed: [],
    }));

    mount({clients: {settings: () => settings({fixedIp: '192.168.1.50'}), apply}});
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await settle();
    setInput(inputs()[0], '');
    await settle();
    button('Save').click();
    await settle();

    expect(confirm).toHaveBeenCalledWith({
      title: 'Remove name?',
      message:
        'The client will become unregistered. In segments where access is blocked for unregistered devices, it will lose access. Client settings (internet access policy, speed limit and others) will also be removed.',
      confirmLabel: 'Remove name',
      cancelLabel: 'Cancel',
      danger: true,
      signal: expect.any(AbortSignal),
    });
    expect(apply).not.toHaveBeenCalled();
    expect(inputs()[0].value).toBe('');

    button('Save').click();
    await settle();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(inputs()[1].value).toBe('192.168.1.50');
    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'name', name: null}]);
  });
});

describe('save results', () => {
  it('reports a fully confirmed write through saved()', async () => {
    mount({
      clients: {apply: () => ({kind: 'written', settings: settings({name: 'Client B'}), unconfirmed: []})},
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(saved).toHaveBeenCalledOnce();
  });

  it('keeps the dialog open and names the fields when the write is not confirmed', async () => {
    mount({
      clients: {
        apply: () => ({
          kind: 'written',
          settings: settings({name: 'Client B'}),
          unconfirmed: [{change: 0, fields: ['name']}],
        }),
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(saved).not.toHaveBeenCalled();
    expect(host.textContent).toContain('The device accepted the changes but does not show them yet: Name.');
    expect(inputs()[0].value).toBe('Client B');
  });

  it('treats unchanged and written-not-reread as saved', async () => {
    mount({clients: {apply: () => ({kind: 'unchanged'})}});
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(saved).toHaveBeenCalledOnce();

    saved.mockClear();
    app?.unmount();

    app = null;

    fixture?.unmount();
    host.remove();
    mount({
      clients: {
        apply: () => ({
          kind: 'written-not-reread',
          settings: settings({name: 'Client B'}),
          error: new Error('read failed'),
        }),
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(saved).toHaveBeenCalledOnce();
  });

  it('offers Save again after NOT_SAVED and calls save()', async () => {
    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError('NOT_SAVED', 'not saved', {settings: settings({name: 'Client B'})});
        },
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(host.textContent).toContain(NOT_SAVED);
    expect(saved).not.toHaveBeenCalled();
    button('Save again').click();
    await settle();
    expect(fixture?.clients?.saveCalls).toBe(1);
    expect(saved).toHaveBeenCalledOnce();
  });

  it('keeps the unsaved warning when the field is edited after NOT_SAVED', async () => {
    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError('NOT_SAVED', 'not saved', {settings: settings({name: 'Client B'})});
        },
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    setInput(inputs()[0], 'Client Bx');
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    expect(host.textContent).toContain(NOT_SAVED);
    expect(button('Save again')).not.toBeNull();
  });

  it('sends nothing twice, marks fields readonly, and disables Cancel while saving', async () => {
    let resolveApply: (value: ClientApplyResult) => void = () => {};
    const pending = new Promise<ClientApplyResult>((resolve) => {
      resolveApply = resolve;
    });
    const apply = vi.fn(() => pending);

    mount({clients: {settings: () => settings(), apply}});
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledOnce();
    expect(buttonTexts()).toContain('Saving…');
    expect(button('Saving…').getAttribute('aria-disabled')).toBe('true');
    expect(button('Cancel').disabled).toBe(true);
    expect(inputs()[0].readonly).toBe(true);
    expect(inputs()[0].hasAttribute('disabled')).toBe(false);

    const link = host.querySelector<HTMLButtonElement>('.client-settings__link');

    expect(link?.getAttribute('aria-disabled')).toBe('true');
    link?.click();
    await settle();
    expect(inputs()[1].value).toBe('');
    resolveApply({kind: 'written', settings: settings({name: 'Client B'}), unconfirmed: []});
    await settle();
    expect(saved).toHaveBeenCalledOnce();
  });

  it('calls save() when an unchanged answer comes after NO_ANSWER', async () => {
    let calls = 0;
    const apply = vi.fn((): ClientApplyResult => {
      calls += 1;

      if (calls === 1) {
        throw new ClientWriteError('NO_ANSWER', 'no answer', {settings: settings()});
      }

      return {kind: 'unchanged'};
    });

    mount({clients: {settings: () => settings(), apply}});
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(host.textContent).toContain(NO_ANSWER);
    expect(fixture?.clients?.saveCalls).toBe(0);

    button('Save').click();
    await settle();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(fixture?.clients?.saveCalls).toBe(1);
    expect(saved).toHaveBeenCalledOnce();
  });

  it('calls save() when unchanged while changes are still unsaved', async () => {
    let calls = 0;
    const apply = vi.fn((): ClientApplyResult => {
      calls += 1;

      if (calls === 1) {
        throw new ClientWriteError('NOT_SAVED', 'not saved', {settings: settings({name: 'Client B'})});
      }

      return {kind: 'unchanged'};
    });

    mount({clients: {settings: () => settings(), apply}});
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    setInput(inputs()[0], 'Client C');
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledTimes(2);
    expect(fixture?.clients?.saveCalls).toBe(1);
    expect(saved).toHaveBeenCalledOnce();
  });

  it('does not pass the layer signal to apply() or save()', async () => {
    const seen: {apply?: unknown; save?: unknown} = {};
    const apply = vi.fn((_mac: string, _changes: readonly ClientChange[], options?: unknown) => {
      seen.apply = options;

      return Promise.reject(new ClientWriteError('NOT_SAVED', 'not saved', {settings: settings({name: 'Client B'})}));
    });
    const save = vi.fn((options?: unknown) => {
      seen.save = options;

      return Promise.resolve();
    });

    mount({
      clients: {settings: () => settings(), apply},
      wrap: (clients) => ({...clients, apply, save}),
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    button('Save again').click();
    await settle();

    expect(seen).toEqual({apply: undefined, save: undefined});
    expect(saved).toHaveBeenCalledOnce();
  });

  it('shows the partial text without the unsaved warning when the save succeeded', async () => {
    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError(
            'REFUSED',
            'refused',
            {
              failures: [{change: 1, message: 'IP rejected'}],
              settings: settings({name: 'Client B'}),
            },
          );
        },
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    setInput(inputs()[1], '192.168.1.70');
    await settle();
    button('Save').click();
    await settle();

    expect(host.textContent).toContain('Some settings could not be saved. IP rejected');
    expect(host.textContent).not.toContain(NOT_SAVED);
    expect(buttonTexts()).not.toContain('Save again');
  });

  it('shows the device refusal text as text and keeps the typed values', async () => {
    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError(
            'REFUSED',
            'refused',
            {
              failures: [{change: 0, message: 'Device says <b>no</b>'}],
              settings: settings(),
            },
          );
        },
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();

    const alert = alerts()[0];

    expect(alert?.textContent).toContain(`${SAVE_FAILED} Device says <b>no</b>`);
    expect(alert?.querySelector('b')).toBeNull();
    expect(inputs()[0].value).toBe('Client B');
    expect(saved).not.toHaveBeenCalled();
  });

  it('reports a partial refusal with the partial text and excludes the host save sentence', async () => {
    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError(
            'REFUSED',
            'refused',
            {
              failures: [
                {change: 1, message: 'IP rejected'},
                {change: 'save', message: 'The device refused the configuration save.'},
              ],
              settings: settings({name: 'Client B'}),
            },
          );
        },
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    setInput(inputs()[1], '192.168.1.70');
    await settle();
    button('Save').click();
    await settle();

    expect(host.textContent).toContain('Some settings could not be saved. IP rejected');
    expect(host.textContent).not.toContain('The device refused the configuration save.');
    expect(host.textContent).toContain(NOT_SAVED);
    expect(button('Save again')).not.toBeNull();
    expect(saved).not.toHaveBeenCalled();
  });

  it('takes the stored value for a field the person did not change', async () => {
    let calls = 0;
    const apply = vi.fn((_mac: string, _changes: readonly ClientChange[]): ClientApplyResult => {
      calls += 1;

      if (calls === 1) {
        throw new ClientWriteError(
          'REFUSED',
          'refused',
          {
            failures: [{change: 0, message: 'rejected'}],
            settings: settings({fixedIp: '192.168.1.50'}),
          },
        );
      }

      return {kind: 'written', settings: settings({name: 'Client B', fixedIp: '192.168.1.50'}), unconfirmed: []};
    });

    mount({clients: {settings: () => settings(), apply}});
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(inputs()[1].value).toBe('192.168.1.50');

    button('Save').click();
    await settle();
    expect(apply.mock.calls[1]?.[1]).toEqual([{kind: 'name', name: 'Client B'}]);
  });

  it('keeps the unsaved warning when Save again fails with NO_ANSWER', async () => {
    const save = vi.fn<PluginClients['save']>(() => Promise.reject(new ClientWriteError('NO_ANSWER', 'no answer')));

    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError('NOT_SAVED', 'not saved', {settings: settings({name: 'Client B'})});
        },
      },
      wrap: withSave(save),
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    button('Save again').click();
    await settle();

    expect(save).toHaveBeenCalledOnce();
    expect(host.textContent).toContain(NOT_SAVED);
    expect(host.textContent).toContain(NO_ANSWER);
    expect(button('Save again')).not.toBeNull();
    expect(saved).not.toHaveBeenCalled();
  });

  it('sends Save again only once while pending', async () => {
    let resolveSave: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const save = vi.fn<PluginClients['save']>(() => pending);

    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError('NOT_SAVED', 'not saved', {settings: settings({name: 'Client B'})});
        },
      },
      wrap: withSave(save),
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    button('Save again').click();
    button('Save again').click();
    await settle();

    expect(save).toHaveBeenCalledOnce();
    expect(button('Save again').getAttribute('aria-disabled')).toBe('true');
    resolveSave();
    await settle();
    expect(saved).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain(NOT_SAVED);
  });

  it('shows the no-answer text and keeps the typed values', async () => {
    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError('NO_ANSWER', 'no answer', {settings: settings()});
        },
      },
    });
    await settle();
    setInput(inputs()[1], '192.168.1.70');
    await settle();
    button('Save').click();
    await settle();
    expect(host.querySelector('.client-settings__footer [role="alert"]')?.textContent).toContain(NO_ANSWER);
    expect(inputs()[1].value).toBe('192.168.1.70');
    expect(saved).not.toHaveBeenCalled();
  });

  it.each(['INVALID', 'UNSUPPORTED'] as const)(
    'shows the generic failure for ClientWriteError %s and keeps the typed values',
    async (code: ClientWriteErrorCode) => {
      mount({
        clients: {
          apply: () => {
            throw new ClientWriteError(code, 'failed', {settings: settings()});
          },
        },
      });
      await settle();
      setInput(inputs()[0], 'Client B');
      await settle();
      button('Save').click();
      await settle();
      expect(alerts()[0]?.textContent?.trim()).toBe(SAVE_FAILED);
      expect(inputs()[0].value).toBe('Client B');
      expect(saved).not.toHaveBeenCalled();
    },
  );

  it('shows a toast for a written answer that arrives after closing', async () => {
    let resolveApply: (value: ClientApplyResult) => void = () => {};
    const pending = new Promise<ClientApplyResult>((resolve) => {
      resolveApply = resolve;
    });

    mount({clients: {apply: () => pending}});
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    app?.unmount();

    app = null;

    resolveApply({kind: 'written', settings: settings({name: 'Client B'}), unconfirmed: []});
    await settle();
    expect(saved).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('success', 'Settings saved.');
  });

  it.each(
    [
      ['NOT_SAVED', 'warning', NOT_SAVED, []],
      ['NO_ANSWER', 'error', NO_ANSWER, []],
      ['REFUSED', 'error', `${SAVE_FAILED} device refused`, [{change: 0, message: 'device refused'}]],
    ] as const,
  )('shows a %s result after closing as a %s toast', async (code, tone, message, failures) => {
    let rejectApply: (reason: unknown) => void = () => {};
    const pending = new Promise<ClientApplyResult>((_resolve, reject) => {
      rejectApply = reject;
    });

    mount({clients: {apply: () => pending}});
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    app?.unmount();

    app = null;

    rejectApply(new ClientWriteError(code, code, {failures: [...failures], settings: settings()}));
    await settle();
    expect(saved).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(tone, message);
  });

  it('clears a previous failure when the user edits a field again', async () => {
    mount({
      clients: {
        apply: () => {
          throw new ClientWriteError('NO_ANSWER', 'no answer', {settings: settings()});
        },
      },
    });
    await settle();
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(alerts()).not.toEqual([]);
    setInput(inputs()[0], 'Client C');
    await settle();
    expect(alerts()).toEqual([]);
  });
});

describe('the footer over the fields', () => {
  let scrollBy: ReturnType<typeof vi.fn>;
  let rects: Map<Element, DOMRect>;
  let growListeners: (() => void)[];

  const rect = (top: number, bottom: number): DOMRect =>
    ({top, bottom, left: 0, right: 100, width: 100, height: bottom - top}) as DOMRect;
  const footer = (): HTMLElement => host.querySelector<HTMLElement>('.client-settings__footer') as HTMLElement;
  const focusOn = (element: Element): void => {
    Object.defineProperty(document, 'activeElement', {get: () => element, configurable: true});
  };
  const mountScrolled = async (options: MountOptions = {}): Promise<void> => {
    mount(options);

    host.style.overflowY = 'auto';
    host.scrollBy = scrollBy as unknown as typeof host.scrollBy;

    await settle();

    rects.set(footer(), rect(700, 780));
  };

  beforeEach(() => {
    scrollBy = vi.fn();
    rects = new Map();
    growListeners = [];

    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => callback(0));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly callback: () => void;

        public constructor(callback: () => void) {
          this.callback = callback;
        }

        public observe(target: Element): void {
          if (target.classList.contains('client-settings__footer')) {
            growListeners.push(this.callback);
          }
        }

        public disconnect(): void {}
      },
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
      return rects.get(this) ?? rect(0, 0);
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'activeElement');
    vi.unstubAllGlobals();
  });

  it('scrolls a field that takes the focus under the footer clear of it', async () => {
    await mountScrolled();
    rects.set(inputs()[1], rect(660, 740));
    inputs()[1].dispatchEvent(new FocusEvent('focusin', {bubbles: true}));

    expect(scrollBy).toHaveBeenCalledExactlyOnceWith({top: 48});
  });

  it('leaves a field in view and the buttons of the footer where they are', async () => {
    await mountScrolled();
    rects.set(inputs()[1], rect(300, 340));
    rects.set(button('Save'), rect(730, 770));
    inputs()[1].dispatchEvent(new FocusEvent('focusin', {bubbles: true}));
    button('Save').dispatchEvent(new FocusEvent('focusin', {bubbles: true}));

    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('scrolls the field in use clear of the footer when a message makes the footer grow', async () => {
    const refusal = {failures: [{change: 0, message: 'no'}], settings: settings()};

    await mountScrolled({
      clients: {
        apply: () => {
          throw new ClientWriteError('REFUSED', 'refused', refusal);
        },
      },
    });
    setInput(inputs()[0], 'Client B');
    await settle();
    button('Save').click();
    await settle();

    expect(alerts()).toHaveLength(1);

    focusOn(inputs()[1]);
    rects.set(inputs()[1], rect(660, 740));
    growListeners.forEach((listener) => listener());

    expect(scrollBy).toHaveBeenCalledExactlyOnceWith({top: 48});
  });

  it('does not move the page when the footer grows while the focus is outside the dialog', async () => {
    await mountScrolled();

    const outside = document.createElement('input');

    document.body.append(outside);
    focusOn(outside);
    rects.set(outside, rect(660, 740));
    growListeners.forEach((listener) => listener());
    outside.remove();

    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('does not move the page when the footer grows while a button of the footer has the focus', async () => {
    await mountScrolled();
    focusOn(button('Save'));
    rects.set(button('Save'), rect(730, 770));
    growListeners.forEach((listener) => listener());

    expect(scrollBy).not.toHaveBeenCalled();
  });
});
