// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {type MndwSpinner, defineMndwUi} from '@mndw/ui';
import {type Mock, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import {
  type RepositoryCatalog,
  type RepositoryResult,
  type RepositoryStatus,
  decodeRepositoryCatalog,
  decodeRepositoryStatus,
} from '../../../services/repository-schema.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import {CatalogState} from './catalog-state.svelte.js';
import RepositoryDialog from './RepositoryDialog.svelte';

const {context} = createTestLocaleController();
const fixture = (name: string): unknown => {
  return JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt', name), 'utf8'));
};
const golden = decodeRepositoryCatalog(fixture('repository-catalog.json'));
const status = decodeRepositoryStatus(fixture('repository-status.json'));
const KEY = 'RWR68sNdr70Wum0IZKhveb+62dcLXhqS2YTb5mLIG+/R+KFH7IZaatPf';

interface Mounted {
  component: ReturnType<typeof mount>;
  target: HTMLElement;
  state: CatalogState;
  refreshRepository: Mock<() => Promise<unknown>>;
  getRepositoryCatalog: Mock<() => Promise<RepositoryCatalog>>;
  setRepositorySettings: Mock<(settings: unknown) => Promise<RepositoryStatus>>;
}

async function mountDialog(result: RepositoryResult = 'ok'): Promise<Mounted> {
  const catalog: RepositoryCatalog = {...golden, result};
  const getRepositoryCatalog = vi.fn(() => Promise.resolve(catalog));
  const refreshRepository = vi.fn(() => Promise.resolve({}));
  const setRepositorySettings = vi.fn((_settings: unknown) => Promise.resolve(status));
  const client = {
    getRepositoryCatalog,
    refreshRepository,
    getRepository: vi.fn(() => Promise.resolve(status)),
    setRepositorySettings,
  } as never;
  const state = new CatalogState({
    client: () => client,
    describe: (error) => (error instanceof Error ? error.message : String(error)),
    onChecked: () => undefined,
    busy: () => false,
    waiting: () => new Set(),
  });
  const target = document.createElement('div');

  document.body.appendChild(target);

  state.catalog = catalog;

  const component = mount(
    RepositoryDialog,
    {target, context, props: {model: state, client, close: () => undefined}},
  );

  await vi.waitFor(() => expect(target.querySelector('.mndw-repository-setting__form')).not.toBeNull());

  return {component, target, state, refreshRepository, getRepositoryCatalog, setRepositorySettings};
}

const settle = (): Promise<void> => new Promise((resolveSettle) => setTimeout(resolveSettle, 50));

function fillKeyAndSave(target: HTMLElement): void {
  const key = target.querySelector<HTMLElement & {value: string}>('.mndw-repository-setting__key-input');

  if (key !== null) {
    key.value = KEY;

    key.dispatchEvent(new Event('input', {bubbles: true}));
  }

  flushSync();
  target.querySelector<HTMLElement>('.mndw-repository-setting__save')?.click();
}

describe('RepositoryDialog', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows what the last check found above the form, in the words of "Add plugin"', async () => {
    const {component, target} = await mountDialog('bad-signature');
    const notice = target.querySelector('[data-state="bad-signature"]');

    expect(notice?.textContent).toContain('The catalog signature does not match the repository key.');
    // The golden catalog holds a stored copy, so the list stays and the notice is a warning, as in "Add plugin".
    expect(notice?.classList).toContain('mndw-alert--warning');
    expect(notice?.compareDocumentPosition(target.querySelector('.mndw-repository-setting') as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );

    void unmount(component);
  });

  it.each(['ok', 'never', 'not-configured'] as const)(
    'says nothing above the form for the result %s: there is no failure to explain',
    async (result) => {
      const {component, target} = await mountDialog(result);

      expect(target.querySelector('[data-state]')).toBeNull();

      void unmount(component);
    },
  );

  it('shows a spinner instead of the old result while a check runs, and the reason when the check itself failed', async () => {
    const {component, target, state} = await mountDialog('unreachable');

    state.checking = true;

    flushSync();

    expect(target.querySelector<MndwSpinner>('mndw-spinner')?.label).toBe('Checking the catalog…');
    expect(target.querySelector('[data-state]')).toBeNull();

    state.checking = false;
    state.checkError = 'daemon down';

    flushSync();

    expect(target.querySelector('mndw-spinner')).toBeNull();
    expect(target.querySelector('.mndw-repository-dialog > [role="alert"]')?.textContent).toContain(
      'Could not check the catalog: daemon down',
    );
    expect(target.querySelector('[data-state]')).toBeNull();

    void unmount(component);
  });

  it('checks once and reads the catalog once after the setting is saved, even while a check runs', async () => {
    const {component, target, state, refreshRepository, getRepositoryCatalog, setRepositorySettings} =
      await mountDialog('unreachable');
    let finishFirst: (value: unknown) => void = () => undefined;

    // A check that is still running when the save finishes must not make the new check a no-op.
    refreshRepository.mockReturnValueOnce(new Promise((resolveCheck) => (finishFirst = resolveCheck)));
    void state.check();
    await vi.waitFor(() => expect(refreshRepository).toHaveBeenCalledOnce());

    refreshRepository.mockClear();
    getRepositoryCatalog.mockClear();
    fillKeyAndSave(target);

    await vi.waitFor(() => expect(setRepositorySettings).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledOnce());
    await settle();

    // Once means once: not skipped because a check ran, and not repeated.
    expect(refreshRepository).toHaveBeenCalledOnce();
    expect(getRepositoryCatalog).toHaveBeenCalledOnce();

    // The old check ends later; it reads the stored catalog once more and does not start another check.
    finishFirst({});
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledTimes(2));
    await settle();

    expect(refreshRepository).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('still checks and reads the catalog once when the window is closed while the setting saves', async () => {
    const {component, target, refreshRepository, getRepositoryCatalog, setRepositorySettings} = await mountDialog(
      'unreachable',
    );
    let finishSave: (value: RepositoryStatus) => void = () => undefined;

    setRepositorySettings.mockReturnValue(new Promise((resolveSave) => (finishSave = resolveSave)));
    refreshRepository.mockClear();
    getRepositoryCatalog.mockClear();
    fillKeyAndSave(target);

    await vi.waitFor(() => expect(setRepositorySettings).toHaveBeenCalledOnce());

    await unmount(component);

    finishSave(status);
    await vi.waitFor(() => expect(refreshRepository).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledOnce());
    await settle();

    expect(refreshRepository).toHaveBeenCalledOnce();
    expect(getRepositoryCatalog).toHaveBeenCalledOnce();
  });

  it('says that installed plugins stay, and where their updates come from', async () => {
    const {component, target} = await mountDialog();

    expect(target.querySelector('.mndw-repository-dialog__keeps')?.textContent).toBe(
      'Installed plugins stay on the device. They get updates only from a repository with the same key.',
    );

    void unmount(component);
  });

  it('puts focus in the address field once the form has loaded', async () => {
    const {component, target} = await mountDialog();

    await vi.waitFor(() => {
      expect(document.activeElement).toBe(target.querySelector('.mndw-repository-setting__address-input'));
    });

    void unmount(component);
  });
});
