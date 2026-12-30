// @vitest-environment happy-dom
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {mount, unmount} from 'svelte';
import {defineMndwUi} from '@mndw/ui';
import {type SelfUpdateClient, SelfUpdateError} from '../../../services/self-update-client.js';
import {createHostServices} from '../../../host-services.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {applyPluginListSnapshot} from '../../../runtime/plugin-load-state.svelte.js';
import type {MgmtClient} from '../../../services/mgmt-client.js';
import type {RepositoryCatalog} from '../../../services/repository-schema.js';
import {createHostServicesContext} from '../../../host-services-context.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {ToastStore} from '../../../services/toast/toast.svelte.js';
import SelfUpdateSettings from './SelfUpdateSettings.svelte';
import selfUpdateSource from './SelfUpdateSettings.svelte?raw';

// The graph owns its store; the tests keep one here and inject it into each graph they mount.
const toast = new ToastStore();
let activeServices!: ReturnType<typeof createHostServices>;

const mountSettings = (
  client: SelfUpdateClient,
  options: {pollIntervalMs?: number; pollAttempts?: number} = {},
  mgmtClient?: Pick<MgmtClient, 'getRepositoryCatalog' | 'refreshRepository'>,
) => {
  const target = document.createElement('div');

  activeServices = {...createHostServices(), toast,
    ...(mgmtClient === undefined ? {} : {mgmtClient: mgmtClient as MgmtClient})};

  document.body.appendChild(target);

  const component = mount(
    SelfUpdateSettings,
    {
      target,
      props: {client, ...options},
      context: createHostServicesContext(activeServices),
    },
  );

  return {component, target};
};

beforeAll(() => {
  defineMndwUi();
});

afterEach(async () => {
  for (const layer of [...activeServices.overlayRuntime.store.layers]) {
    layer.close(undefined, 'api');
  }

  document.body.innerHTML = '';

  applyPluginListSnapshot([]);

  await activeServices.locale.setLocale('en');

  toast.clear();
  vi.useRealTimers();
});

function fakeClient(overrides: Partial<SelfUpdateClient> = {}): SelfUpdateClient {
  return {
    status: vi.fn().mockResolvedValue({state: 'idle', version: '0.0.3', rollbackVersion: '0.0.2'}),
    check: vi.fn().mockResolvedValue({
      currentVersion: '0.0.3',
      targetVersion: '0.0.4',
      updateAvailable: true,
      rollbackVersion: '0.0.2',
      rollbackAvailable: true,
    }),
    apply: vi.fn().mockResolvedValue({operation: 'update', targetVersion: '0.0.4'}),
    revert: vi.fn().mockResolvedValue({operation: 'revert', targetVersion: '0.0.2'}),
    ...overrides,
  };
}

describe('SelfUpdateSettings', () => {
  it('shows running and rollback versions', async () => {
    const client = fakeClient();
    const {component, target} = mountSettings(client);

    await vi.waitFor(() => expect(target.textContent).toContain('Running version: 0.0.3'));
    expect(target.textContent).toContain('Rollback version: 0.0.2');

    void unmount(component);
  });

  it('shows an info toast when Check completes with no update available', async () => {
    const client = fakeClient({
      check: vi.fn().mockResolvedValue({
        currentVersion: '0.0.3',
        updateAvailable: false,
        rollbackAvailable: false,
      }),
    });
    const {component, target} = mountSettings(client);

    await vi.waitFor(() => expect(target.textContent).toContain('Running version: 0.0.3'));
    target.querySelectorAll('mndw-button')[0]?.click();

    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({
        key: 'settings.self-update.check',
        variant: 'info',
        message: hostT('settings.self-update-no-update'),
      })
    );
    expect(target.textContent).not.toContain('Update available:');
    await unmount(component);
  });
});

it('uses accepted apply target and terminal status version', async () => {
  vi.useFakeTimers();

  const status = vi.fn()
    .mockResolvedValueOnce({state: 'idle', version: '0.0.3'})
    .mockResolvedValueOnce({state: 'in-progress', operation: 'update', version: '0.0.3', targetVersion: '0.0.5'})
    .mockResolvedValueOnce({state: 'idle', version: '0.0.5', rollbackVersion: '0.0.3'});
  let resolveApply: ((value: {operation: 'update'; targetVersion: string}) => void) | undefined;
  const client = fakeClient({
    status,
    apply: vi.fn().mockImplementation(() => {
      return new Promise((resolve) => {
        resolveApply = resolve;
      });
    }),
  });
  const {component, target} = mountSettings(client, {pollIntervalMs: 10, pollAttempts: 3});

  await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));
  target.querySelectorAll('mndw-button')[0]?.dispatchEvent(new Event('click', {bubbles: true}));
  await vi.waitFor(() => expect(target.textContent).toContain('Update available: 0.0.4'));
  target.querySelectorAll('mndw-button')[1]?.dispatchEvent(new Event('click', {bubbles: true}));
  await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));
  activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelectorAll('mndw-button')[1]?.click();
  await vi.waitFor(() => {
    const spinner = target.querySelector('mndw-spinner');

    expect(spinner?.label).toContain('Preparing update…');
  });
  resolveApply?.({operation: 'update', targetVersion: '0.0.5'});
  await vi.advanceTimersByTimeAsync(10);
  await vi.advanceTimersByTimeAsync(10);
  await vi.waitFor(() =>
    expect(toast.toasts[0]).toMatchObject({
      variant: 'success',
      message: 'Update complete. Running version: 0.0.5',
    })
  );
  expect(target.querySelector('[role="status"]')).toBeNull();
  expect(status).toHaveBeenCalledTimes(3);

  void unmount(component);
});

it('requires confirmation before applying an update and opens a blocking progress modal', async () => {
  let resolveApply: ((value: {operation: 'update'; targetVersion: string}) => void) | undefined;
  const apply = vi.fn().mockImplementation(() => {
    return new Promise((resolve) => {
      resolveApply = resolve;
    });
  });
  const client = fakeClient({
    apply,
  });
  const {component, target} = mountSettings(client);

  await vi.waitFor(() => expect(target.querySelectorAll('mndw-button')[1]?.hasAttribute('disabled')).toBe(true));
  target.querySelectorAll('mndw-button')[0]?.click();
  await vi.waitFor(() => expect(target.textContent).toContain('Update available: 0.0.4'));
  target.querySelectorAll('mndw-button')[1]?.click();

  await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));
  expect(apply).not.toHaveBeenCalled();
  expect(activeServices.overlayRuntime.store.layers[0]?.shell?.description).toBe(
    'Install update to 0.0.4? mndw will restart.',
  );

  activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelectorAll('mndw-button')[1]?.click();

  await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));

  const [progress] = activeServices.overlayRuntime.store.layers;
  const progressSpinner = progress?.contentElement.querySelector('mndw-spinner');

  expect(progress?.closeOnEscape).toBe(false);
  expect(progress?.shell?.showCloseButton).toBe(false);
  expect(progressSpinner?.label).toContain('Preparing update…');

  resolveApply?.({operation: 'update', targetVersion: '0.0.4'});
  void unmount(component);
});

it('requires confirmation before reverting', async () => {
  const revert = vi.fn().mockResolvedValue({operation: 'revert' as const, targetVersion: '0.0.2'});
  const client = fakeClient({revert});
  const {component, target} = mountSettings(client);

  await vi.waitFor(() => expect(target.textContent).toContain('Rollback version: 0.0.2'));
  target.querySelectorAll('mndw-button')[2]?.click();

  await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));
  expect(revert).not.toHaveBeenCalled();
  expect(activeServices.overlayRuntime.store.layers[0]?.shell?.description).toBe(
    'Revert to 0.0.2? mndw will restart.',
  );

  activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelectorAll('mndw-button')[1]?.click();
  await vi.waitFor(() => expect(revert).toHaveBeenCalledOnce());

  void unmount(component);
});

it('makes the progress modal closable when completion cannot be confirmed', async () => {
  vi.useFakeTimers();

  const status = vi.fn()
    .mockResolvedValueOnce({state: 'idle', version: '0.0.3', rollbackVersion: '0.0.2'})
    .mockResolvedValue({state: 'in-progress', operation: 'update', version: '0.0.3', targetVersion: '0.0.4'});
  const apply = vi.fn().mockResolvedValue({operation: 'update' as const, targetVersion: '0.0.4'});
  const client = fakeClient({status, apply});
  const {component, target} = mountSettings(client, {pollIntervalMs: 10, pollAttempts: 1});

  await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));
  target.querySelectorAll('mndw-button')[0]?.click();
  await vi.waitFor(() => expect(target.textContent).toContain('Update available: 0.0.4'));
  target.querySelectorAll('mndw-button')[1]?.click();
  await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));
  activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelectorAll('mndw-button')[1]?.click();

  await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());

  const progressSpinner = activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelector('mndw-spinner');

  await vi.waitFor(() =>
    expect(
      progressSpinner?.label,
    )
      .toContain(
        'Updating to 0.0.4…',
      )
  );
  await vi.advanceTimersByTimeAsync(10);
  await vi.waitFor(() => {
    const content = activeServices.overlayRuntime.store.layers[0]?.contentElement;

    expect(content?.querySelector('mndw-spinner')).toBeNull();
    expect(content?.querySelector('p[role="status"]')?.textContent).toContain(
      'Unable to confirm self-update completion.',
    );
  });

  const [progress] = activeServices.overlayRuntime.store.layers;

  expect(progress?.contentElement.querySelector('mndw-spinner')).toBeNull();
  expect(progress?.contentElement.querySelector('p[role="status"]')?.textContent).toContain(
    'Unable to confirm self-update completion.',
  );
  expect(progress?.contentElement.querySelector('[role="alert"]')).toBeNull();
  expect(progress?.closeOnEscape).toBe(false);
  expect(progress?.shell?.showCloseButton).toBe(false);
  expect(progress?.contentElement.querySelector('mndw-button')).not.toBeNull();

  progress?.contentElement.querySelector('mndw-button')?.click();
  await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(0));
  expect(target.querySelector('[role="status"]')?.textContent).toContain(
    hostT('settings.self-update-unconfirmed'),
  );
  expect(target.querySelector('[role="alert"]')).toBeNull();

  void unmount(component);
});

describe('SelfUpdateSettings errors', () => {
  it('does not expose raw failure detail', async () => {
    const client = fakeClient({
      status: vi.fn().mockResolvedValue({state: 'failed', version: '0.0.3', failureCode: 'opkg-install-failed'}),
    });
    const {component, target} = mountSettings(client);

    await vi.waitFor(() => expect(target.textContent).toContain('Update package installation failed.'));
    expect(target.querySelector('[role="alert"]')).not.toBeNull();
    expect(target.textContent).not.toContain('opkg-install-failed');

    void unmount(component);
  });

  it.each(
    [
      {
        code: 'SELF_UPDATE_NOT_AVAILABLE',
        variant: 'info',
        messageKey: 'settings.self-update-no-update',
      },
      {
        code: 'SELF_UPDATE_ROLLBACK_UNAVAILABLE',
        variant: 'info',
        messageKey: 'settings.self-update-rollback-unavailable',
      },
      {
        code: 'UNKNOWN',
        variant: 'error',
        messageKey: 'settings.self-update-failure-generic',
      },
    ] as const,
  )('shows $code action outcome as a toast', async ({code, variant, messageKey}) => {
    const client = fakeClient({apply: vi.fn().mockRejectedValue(new SelfUpdateError('private detail', code))});
    const {component, target} = mountSettings(client);

    target.querySelectorAll('mndw-button')[0]?.click();
    await vi.waitFor(() => expect(target.textContent).toContain('Update available: 0.0.4'));
    target.querySelectorAll('mndw-button')[1]?.click();
    await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));
    activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelectorAll('mndw-button')[1]?.click();

    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({
        variant,
        message: hostT(messageKey),
      })
    );
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(target.textContent).not.toContain('private detail');

    void unmount(component);
  });
});

describe('SelfUpdateSettings layout', () => {
  // jsdom computes no layout, so the rules are checked in the stylesheet text.
  it('keeps the section grid to one shrinkable column and wraps long version text', () => {
    expect(selfUpdateSource).toMatch(
      /\.mndw-self-update-settings\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/u,
    );
    expect(selfUpdateSource).toMatch(/\.mndw-self-update-settings p\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
  });
});

const plugin = (name: string, source: PluginListEntry['source'] = 'registry'): PluginListEntry => ({
  name,
  version: '1.0.0',
  label: name,
  entry: 'index.js',
  source,
  approval: 'approved',
  enabled: true,
  backend: {routes: {}},
  type: 'page',
  route: `/${name}`,
});
const listing = (
  levels: Record<string, string[]>,
  result: RepositoryCatalog['result'] = 'ok',
): RepositoryCatalog => ({
  checkedAt: null,
  expiresAt: null,
  stale: false,
  result,
  plugins: Object.entries(levels).map(([name, list]) => ({name, levels: list}) as RepositoryCatalog['plugins'][number]),
});
const names = (count: number): string[] => Array.from({length: count}, (_, index) => `plugin-${index}`);
const newLevelCheck = {
  currentVersion: '0.8.2',
  targetVersion: '0.9.0',
  updateAvailable: true,
  rollbackAvailable: false,
};
const mgmt = (stored: RepositoryCatalog | Error) => ({
  getRepositoryCatalog: vi.fn().mockImplementation(() =>
    stored instanceof Error ? Promise.reject(stored) : Promise.resolve(stored)
  ),
  refreshRepository: vi.fn().mockResolvedValue({}),
});
const runCheck = async (target: HTMLElement): Promise<void> => {
  target.querySelectorAll('mndw-button')[0]?.click();

  await vi.waitFor(() => expect(target.textContent).toContain('Update available: 0.9.0'));
};
const line = (target: HTMLElement): string | undefined => {
  return [...target.querySelectorAll('p')].find((paragraph) =>
    /no version for mndw|нет версии для mndw/u.test(paragraph.textContent ?? '')
  )
    ?.textContent?.trim();
};

describe('SelfUpdateSettings plugin coverage line', () => {
  it.each(
    [
      {
        locale: 'en',
        count: 1,
        text:
          '1 installed plugin has no version for mndw 0.9 in the catalog yet. It will still load, but may not work.',
      },
      {
        locale: 'en',
        count: 3,
        text:
          '3 installed plugins have no version for mndw 0.9 in the catalog yet. They will still load, but may not work.',
      },
      {
        locale: 'ru',
        count: 1,
        text:
          'У 1 установленного плагина в каталоге пока нет версии для mndw 0.9. Он загрузится, но может не работать.',
      },
      {
        locale: 'ru',
        count: 3,
        text:
          'У 3 установленных плагинов в каталоге пока нет версии для mndw 0.9. Они загрузятся, но могут не работать.',
      },
      {
        locale: 'ru',
        count: 5,
        text:
          'У 5 установленных плагинов в каталоге пока нет версии для mndw 0.9. Они загрузятся, но могут не работать.',
      },
      {
        locale: 'ru',
        count: 21,
        text:
          'У 21 установленного плагина в каталоге пока нет версии для mndw 0.9. Они загрузятся, но могут не работать.',
      },
    ],
  )('says "$text" for $count in $locale, before the update button', async ({locale, count, text}) => {
    const client = fakeClient({check: vi.fn().mockResolvedValue(newLevelCheck)});
    const listed = names(count);
    const {component, target} = mountSettings(
      client,
      {},
      mgmt(listing(Object.fromEntries(listed.map((name) => [name, ['0.8']])))),
    );

    await activeServices.locale.setLocale(locale);

    applyPluginListSnapshot(listed.map((name) => plugin(name)));

    target.querySelectorAll('mndw-button')[0]?.click();

    await vi.waitFor(() => expect(line(target)).toBe(text));

    const paragraph = [...target.querySelectorAll('p')].find((candidate) => candidate.textContent?.trim() === text);
    const apply = target.querySelectorAll('mndw-button')[1];

    expect(paragraph?.compareDocumentPosition(apply as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(paragraph?.closest('section')).toBe(target.querySelector('section'));
    expect(paragraph?.closest('[aria-hidden="true"]')).toBeNull();

    void unmount(component);
  });

  it('asks the repository once, reads the stored catalog after it, and leaves the update button usable', async () => {
    const client = fakeClient({check: vi.fn().mockResolvedValue(newLevelCheck)});
    const stored = mgmt(listing({one: ['0.8']}));
    const {component, target} = mountSettings(client, {}, stored);

    applyPluginListSnapshot([plugin('one')]);

    await runCheck(target);
    await vi.waitFor(() => expect(line(target)).toContain('1 installed plugin'));

    await vi.waitFor(() => expect(stored.getRepositoryCatalog).toHaveBeenCalledTimes(2));

    expect(stored.refreshRepository).toHaveBeenCalledOnce();
    expect(target.querySelectorAll('mndw-button')[1]?.hasAttribute('disabled')).toBe(false);

    target.querySelectorAll('mndw-button')[1]?.click();

    await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));

    void unmount(component);
  });

  it('says nothing and keeps the stored line when the request to the repository fails', async () => {
    const client = fakeClient({check: vi.fn().mockResolvedValue(newLevelCheck)});
    const stored = mgmt(listing({one: ['0.8']}));

    stored.refreshRepository.mockRejectedValue(new Error('timeout'));

    const {component, target} = mountSettings(client, {}, stored);

    applyPluginListSnapshot([plugin('one')]);

    await runCheck(target);
    await vi.waitFor(() => expect(stored.refreshRepository).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(line(target)).toContain('1 installed plugin');
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(toast.toasts).toHaveLength(0);

    void unmount(component);
  });

  it('shows no line and no error when the catalog cannot be read', async () => {
    const client = fakeClient({check: vi.fn().mockResolvedValue(newLevelCheck)});
    const stored = mgmt(new Error('newer format'));
    const {component, target} = mountSettings(client, {}, stored);

    applyPluginListSnapshot([plugin('one')]);

    await runCheck(target);
    await vi.waitFor(() => expect(stored.getRepositoryCatalog).toHaveBeenCalled());

    expect(line(target)).toBeUndefined();
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(toast.toasts).toHaveLength(0);

    void unmount(component);
  });

  it('does not read the catalog when the new mndw keeps the level', async () => {
    const client = fakeClient({check: vi.fn().mockResolvedValue({...newLevelCheck, targetVersion: '0.8.3'})});
    const stored = mgmt(listing({one: ['0.8']}));
    const {component, target} = mountSettings(client, {}, stored);

    applyPluginListSnapshot([plugin('one')]);

    target.querySelectorAll('mndw-button')[0]?.click();

    await vi.waitFor(() => expect(target.textContent).toContain('Update available: 0.8.3'));

    expect(stored.getRepositoryCatalog).not.toHaveBeenCalled();
    expect(line(target)).toBeUndefined();

    void unmount(component);
  });

  it('reads the stored catalog again when the plugin list is reloaded, and counts the new list', async () => {
    const client = fakeClient({check: vi.fn().mockResolvedValue(newLevelCheck)});
    const stored = mgmt(listing({one: ['0.8'], two: ['0.8']}));
    const {component, target} = mountSettings(client, {}, stored);

    applyPluginListSnapshot([plugin('one'), plugin('two')]);

    await runCheck(target);
    await vi.waitFor(() => expect(line(target)).toContain('2 installed plugins'));
    await vi.waitFor(() => expect(stored.getRepositoryCatalog).toHaveBeenCalledTimes(2));

    // The plugin manager reloads the list when its repository check ends; that check has stored a new catalog.
    stored.getRepositoryCatalog.mockResolvedValue(listing({one: ['0.8', '0.9'], two: ['0.8']}));

    applyPluginListSnapshot([plugin('one'), plugin('two')]);

    await vi.waitFor(() => expect(line(target)).toContain('1 installed plugin'));
    // Once per visit: a new plugin list reads the stored copy again and asks nobody.
    expect(stored.refreshRepository).toHaveBeenCalledOnce();

    applyPluginListSnapshot([plugin('one')]);

    await vi.waitFor(() => expect(line(target)).toBeUndefined());

    void unmount(component);
  });

  it('ignores a read that answers after a newer one', async () => {
    const client = fakeClient({check: vi.fn().mockResolvedValue(newLevelCheck)});
    const answers: Array<(catalog: RepositoryCatalog) => void> = [];
    const stored = mgmt(listing({}));

    stored.getRepositoryCatalog.mockImplementation(() =>
      new Promise<RepositoryCatalog>((resolve) => {
        answers.push(resolve);
      })
    );

    const {component, target} = mountSettings(client, {}, stored);

    applyPluginListSnapshot([plugin('one'), plugin('two')]);

    await runCheck(target);
    // The read at once, and the read after the repository answered.
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    applyPluginListSnapshot([plugin('one'), plugin('two')]);

    await vi.waitFor(() => expect(answers).toHaveLength(3));

    answers[2]?.(listing({one: ['0.8'], two: ['0.8']}));

    await vi.waitFor(() => expect(line(target)).toContain('2 installed plugins'));

    answers[1]?.(listing({one: ['0.8'], two: ['0.8', '0.9']}));

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(line(target)).toContain('2 installed plugins');

    void unmount(component);
  });

  it('keeps the last catalog it read when a later read fails, with no error', async () => {
    const client = fakeClient({check: vi.fn().mockResolvedValue(newLevelCheck)});
    const stored = mgmt(listing({one: ['0.8']}));
    const {component, target} = mountSettings(client, {}, stored);

    applyPluginListSnapshot([plugin('one')]);

    await runCheck(target);
    await vi.waitFor(() => expect(line(target)).toContain('1 installed plugin'));
    await vi.waitFor(() => expect(stored.getRepositoryCatalog).toHaveBeenCalledTimes(2));

    stored.getRepositoryCatalog.mockRejectedValue(new Error('timeout'));

    applyPluginListSnapshot([plugin('one')]);

    await vi.waitFor(() => expect(stored.getRepositoryCatalog).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(line(target)).toContain('1 installed plugin');
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(toast.toasts).toHaveLength(0);

    void unmount(component);
  });

  it('follows a new update check', async () => {
    const client = fakeClient({
      check: vi.fn()
        .mockResolvedValueOnce(newLevelCheck)
        .mockResolvedValueOnce({...newLevelCheck, targetVersion: '0.8.3'}),
    });
    const {component, target} = mountSettings(client, {}, mgmt(listing({one: ['0.8']})));

    applyPluginListSnapshot([plugin('one')]);

    target.querySelectorAll('mndw-button')[0]?.click();

    await vi.waitFor(() => expect(line(target)).toContain('1 installed plugin'));

    target.querySelectorAll('mndw-button')[0]?.click();

    await vi.waitFor(() => expect(target.textContent).toContain('Update available: 0.8.3'));
    expect(line(target)).toBeUndefined();

    void unmount(component);
  });
});
