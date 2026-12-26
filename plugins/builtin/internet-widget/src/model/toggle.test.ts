import {describe, expect, it, vi} from 'vitest';
import {
  type InterfaceApplyResult,
  InterfaceWriteError,
  type OverlayConfirmOptions,
  type OverlayService,
  type RciQuery,
} from '@mndw/sdk';
import type {Translator} from '@mndw/sdk/svelte';
import {createCollection} from '../fixtures/model-fixture';
import {type WanConnection, buildConnections} from './connections';
import {DEFAULT_SETTINGS} from './settings';
import {type ToggleDeps, confirmToggle, toggleConnection} from './toggle';

const OFF_QUERIES: readonly RciQuery[] = [
  {path: 'interface', data: {up: false, name: 'GigabitEthernet1'}, extractData: false},
];

function isp(): {connection: WanConnection; deps: ToggleDeps; apply: ReturnType<typeof vi.fn>} {
  const collection = createCollection();
  const connection = buildConnections(collection).find((candidate) => candidate.id === 'GigabitEthernet1');

  if (connection === undefined) {
    throw new Error('the fixture has no GigabitEthernet1 connection');
  }

  const apply = vi.fn((_queries: readonly RciQuery[]): Promise<InterfaceApplyResult> => {
    return Promise.resolve({kind: 'unchanged', replies: null});
  });
  const deps: ToggleDeps = {
    currentEntity: (id) => collection.get(id) ?? null,
    apply,
    confirm: () => Promise.resolve(true),
  };

  return {connection, deps, apply};
}

function writeError(message: string): InterfaceWriteError {
  return new InterfaceWriteError(
    [{query: OFF_QUERIES[0], errors: {interface: {code: '1', message}}}],
    null,
  );
}

describe('toggleConnection', () => {
  it('sends the up flag of the root only and reports a re-read write as written', async () => {
    const {connection, deps, apply} = isp();

    apply.mockResolvedValue({kind: 'written', replies: {} as never});

    await expect(toggleConnection(connection, false, deps)).resolves.toEqual({kind: 'written'});
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(OFF_QUERIES);
  });

  it('sends nothing when the saved value already is the wanted one', async () => {
    const {connection, deps, apply} = isp();

    await expect(toggleConnection(connection, true, deps)).resolves.toEqual({kind: 'unchanged'});
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith([]);
  });

  it('reports a write that was saved but not read again', async () => {
    const {connection, deps, apply} = isp();

    apply.mockResolvedValue({kind: 'written-not-reread', replies: null, error: new Error('offline')});

    await expect(toggleConnection(connection, false, deps)).resolves.toEqual({kind: 'saved-not-reread'});
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('gives the text of the device when it refuses the change', async () => {
    const {connection, deps, apply} = isp();

    apply.mockRejectedValue(writeError('last connection cannot be disabled'));

    await expect(toggleConnection(connection, false, deps)).resolves.toEqual({
      kind: 'rejected',
      message: 'last connection cannot be disabled',
    });
  });

  it('gives no text when the device refuses without one', async () => {
    const {connection, deps, apply} = isp();

    apply.mockRejectedValue(writeError('  '));

    await expect(toggleConnection(connection, false, deps)).resolves.toEqual({kind: 'rejected', message: null});
  });

  it('treats any other error as an unknown outcome', async () => {
    const {connection, deps, apply} = isp();

    apply.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(toggleConnection(connection, false, deps)).resolves.toEqual({kind: 'unknown'});
  });

  it('sends nothing when the confirmation is declined', async () => {
    const {connection, deps, apply} = isp();
    const confirm = vi.fn(() => Promise.resolve(false));

    await expect(toggleConnection(connection, false, {...deps, confirm})).resolves.toEqual({kind: 'cancelled'});
    expect(confirm).toHaveBeenCalledWith(connection, false);
    expect(apply).not.toHaveBeenCalled();
  });

  it('asks again for the entity after the confirmation and stops when the connection is gone', async () => {
    const {connection, deps, apply} = isp();
    let present = true;
    const confirm = vi.fn(() => {
      present = false;

      return Promise.resolve(true);
    });

    const result = await toggleConnection(
      connection,
      false,
      {
        ...deps,
        confirm,
        currentEntity: (id) => (present ? deps.currentEntity(id) : null),
      },
    );

    expect(result).toEqual({kind: 'gone'});
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('confirmToggle', () => {
  it('asks before turning a connection off when the setting is enabled', async () => {
    const confirm = vi.fn((_options: OverlayConfirmOptions) => Promise.resolve(false));
    const overlay = {confirm} as unknown as OverlayService;
    const translator = {
      t: (key: string, values?: Record<string, unknown>) => {
        return key === 'toggle.confirm-message' ? `${String(values?.name)} stops working.` : key;
      },
    } as Translator;

    await expect(confirmToggle(false, DEFAULT_SETTINGS, overlay, translator, 'Broadband connection')).resolves.toBe(
      false,
    );
    expect(confirm).toHaveBeenCalledWith({
      title: 'toggle.confirm-title',
      message: 'Broadband connection stops working.',
      confirmLabel: 'toggle.confirm-off',
      danger: true,
    });
  });

  it('does not ask when turning on', async () => {
    const confirm = vi.fn((_options: OverlayConfirmOptions) => Promise.resolve(true));
    const overlay = {confirm} as unknown as OverlayService;
    const translator = {t: (key: string) => key} as Translator;

    await expect(confirmToggle(true, DEFAULT_SETTINGS, overlay, translator, 'Broadband connection')).resolves.toBe(
      true,
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it('does not ask when confirmation is disabled', async () => {
    const confirm = vi.fn((_options: OverlayConfirmOptions) => Promise.resolve(true));
    const overlay = {confirm} as unknown as OverlayService;
    const translator = {t: (key: string) => key} as Translator;

    await expect(
      confirmToggle(
        false,
        {...DEFAULT_SETTINGS, askBeforeTurningOff: false},
        overlay,
        translator,
        'Broadband connection',
      ),
    ).resolves.toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});
