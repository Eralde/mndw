// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {type MndwInput, type MndwSpinner, defineMndwUi} from '@mndw/ui';
import {type Mock, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import {
  type RepositoryCatalog,
  type RepositoryStatus,
  decodeRepositoryCatalog,
  decodeRepositoryStatus,
} from '../../../services/repository-schema.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import AddPluginDialog from './AddPluginDialog.svelte';
import dialogSource from './AddPluginDialog.svelte?raw';
import {CatalogState} from './catalog-state.svelte.js';

const {context} = createTestLocaleController();
const golden = decodeRepositoryCatalog(
  JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt/repository-catalog.json'), 'utf8')),
);

const status = decodeRepositoryStatus(
  JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt/repository-status.json'), 'utf8')),
);

interface Mounted {
  component: ReturnType<typeof mount>;
  target: HTMLElement;
  state: CatalogState;
  getRepositoryCatalog: Mock<() => Promise<RepositoryCatalog>>;
  refreshRepository: Mock<() => Promise<unknown>>;
  setRepositorySettings: Mock<(settings: unknown) => Promise<RepositoryStatus>>;
  onInstall: Mock<(plugin: {name: string; version: string}) => void>;
  onChooseFile: Mock<() => void>;
  onChecked: Mock<() => void>;
}

async function mountDialog(
  names: string[],
  props: Partial<Pick<RepositoryCatalog, 'result' | 'stale' | 'expiresAt'>> & {busy?: boolean} = {},
): Promise<Mounted> {
  const catalog: RepositoryCatalog = {
    ...golden,
    result: props.result ?? 'ok',
    stale: props.stale ?? false,
    expiresAt: props.expiresAt === undefined ? golden.expiresAt : props.expiresAt,
    plugins: golden.plugins.filter((row) => names.includes(row.name)),
  };
  const getRepositoryCatalog = vi.fn(() => Promise.resolve(catalog));
  const refreshRepository = vi.fn(() => Promise.resolve({}));
  const setRepositorySettings = vi.fn((_settings: unknown) => Promise.resolve(status));
  const onInstall = vi.fn((_plugin: {name: string; version: string}) => undefined);
  const onChooseFile = vi.fn();
  const onChecked = vi.fn();
  const target = document.createElement('div');

  document.body.appendChild(target);

  const client = {
    getRepositoryCatalog,
    refreshRepository,
    getRepository: vi.fn(() => Promise.resolve(status)),
    setRepositorySettings,
  } as never;
  const state = new CatalogState({
    client: () => client,
    describe: (error) => (error instanceof Error ? error.message : String(error)),
    onChecked,
    busy: () => props.busy ?? false,
    waiting: () => new Set(),
  });

  state.open();

  const component = mount(
    AddPluginDialog,
    {
      target,
      context,
      props: {model: state, client, onInstall, onChooseFile, close: () => undefined},
    },
  );

  await vi.waitFor(() => expect(target.querySelector('.mndw-add__row, .mndw-add__empty, [data-state]')).not.toBeNull());
  await vi.waitFor(() => expect(target.querySelector('.mndw-add__check-now')?.hasAttribute('disabled')).toBe(false));

  return {component, target, state, getRepositoryCatalog, refreshRepository, setRepositorySettings, onInstall,
    onChooseFile, onChecked};
}

const toggle = (target: HTMLElement): HTMLElement => {
  return target.querySelector<HTMLElement>('.mndw-add__setting-toggle') as HTMLElement;
};

const settle = (): Promise<void> => new Promise((resolveSettle) => setTimeout(resolveSettle, 50));

const listedNames = (target: HTMLElement): string[] => {
  return [...target.querySelectorAll<HTMLElement>('.mndw-add__row')].map((row) => row.dataset.name ?? '');
};

async function fillKeyAndSave(target: HTMLElement): Promise<void> {
  await vi.waitFor(() => expect(target.querySelector('.mndw-repository-setting__key-input')).not.toBeNull());

  const key = target.querySelector<HTMLElement & {value: string}>('.mndw-repository-setting__key-input');

  if (key !== null) {
    key.value = 'RWR68sNdr70Wum0IZKhveb+62dcLXhqS2YTb5mLIG+/R+KFH7IZaatPf';

    key.dispatchEvent(new Event('input', {bubbles: true}));
  }

  flushSync();
  target.querySelector<HTMLElement>('.mndw-repository-setting__save')?.click();
}

const button = (target: HTMLElement, name: string): HTMLElement & {disabled: boolean} => {
  return target.querySelector(`[data-name="${name}"] .mndw-add__install`) as HTMLElement & {disabled: boolean};
};

function search(target: HTMLElement, value: string): void {
  const input = target.querySelector<MndwInput>('.mndw-add__search');

  if (input !== null) {
    input.value = value;

    input.dispatchEvent(new Event('input', {bubbles: true}));
    flushSync();
  }
}

describe('AddPluginDialog', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows a plugin as its name, its description and one button, and leaves the facts to the approval dialog', async () => {
    const {component, target} = await mountDialog(['sample-widget', 'sample-backend']);
    const row = target.querySelector('[data-name="sample-backend"]');

    expect(row?.querySelector('.mndw-add__label')?.textContent?.trim()).toBe('Sample backend');
    expect(row?.querySelector('.mndw-add__description')).not.toBeNull();
    expect(row?.querySelectorAll('mndw-button')).toHaveLength(1);
    // Version, author, size, license, source and the backend badge are read where the person decides.
    expect(row?.textContent).not.toMatch(/Version|License|MIT|Source|backend program/);
    expect(row?.querySelector('a, .mndw-badge')).toBeNull();

    void unmount(component);
  });

  describe('install from a file', () => {
    const fileButton = (target: HTMLElement): (HTMLElement & {disabled: boolean}) | null =>
      target.querySelector('.mndw-add__file');

    it('offers the button above the small line, named as the person reads it', async () => {
      const {component, target} = await mountDialog(['sample-widget']);
      const file = fileButton(target);

      expect(file?.textContent?.trim()).toBe('Install from file');
      expect(file?.disabled).toBe(false);
      expect(file?.compareDocumentPosition(target.querySelector('.mndw-add__bar') as Node)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );

      void unmount(component);
    });

    it.each(['not-configured', 'unreachable', 'invalid'] as const)(
      'is there with the repository answer %s and with an empty catalog',
      async (result) => {
        const {component, target} = await mountDialog([], {result});

        expect(fileButton(target)).not.toBeNull();

        void unmount(component);
      },
    );

    it('asks the page for the file dialog on a press', async () => {
      const {component, target, onChooseFile} = await mountDialog(['sample-widget']);

      fileButton(target)?.click();

      expect(onChooseFile).toHaveBeenCalledOnce();

      void unmount(component);
    });

    it('is off while another upload or update runs, and presses nothing', async () => {
      const {component, target} = await mountDialog(['sample-widget'], {busy: true});

      expect(fileButton(target)?.disabled).toBe(true);

      void unmount(component);
    });

    it('is off while a plugin from the catalog installs', async () => {
      const {component, target, state} = await mountDialog(['sample-widget']);

      state.installing = 'sample-widget';

      flushSync();

      expect(fileButton(target)?.disabled).toBe(true);

      void unmount(component);
    });
  });

  it('turns every install button off while another upload or install runs', async () => {
    const {component} = await mountDialog(['sample-widget', 'sample-backend'], {busy: true});

    expect(button(document.body, 'sample-widget').disabled).toBe(true);
    expect(button(document.body, 'sample-backend').disabled).toBe(true);

    void unmount(component);
  });

  it('names each button by its plugin and adds the reason to a disabled one', async () => {
    const {component, target} = await mountDialog(['sample-widget', 'sample-new']);
    const description = (name: string): string | null => {
      return button(target, name).shadowRoot?.querySelector('button')?.getAttribute('aria-description') ?? null;
    };

    expect(button(target, 'sample-widget').getAttribute('aria-describedby')).toBe('mndw-add-label-sample-widget');
    expect(button(target, 'sample-new').getAttribute('aria-describedby')).toBe(
      'mndw-add-label-sample-new mndw-add-note-sample-new',
    );
    await vi.waitFor(() => expect(description('sample-widget')).toBe('Sample widget'));
    await vi.waitFor(() => expect(description('sample-new')).toBe('Sample new Needs mndw 0.9 or newer.'));
    expect(button(target, 'sample-new').disabled).toBe(true);

    void unmount(component);
  });

  it('reserves a fixed action slot for the install spinner and keeps its label only as the accessible name', () => {
    expect(dialogSource).toMatch(
      /\.mndw-add__progress\s*\{[^}]*width:\s*var\(--mndw-space-4\);[^}]*height:\s*var\(--mndw-space-4\);/s,
    );

    const spinnerRule = dialogSource.match(/\.mndw-add__spinner\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(spinnerRule).not.toMatch(/display:\s*block/);
    expect(dialogSource).toMatch(/\.mndw-add__spinner::part\(label\)\s*\{\s*display:\s*none;\s*\}/);
  });

  it('hands the plugin to the page on a press, and starts nothing from the running row or while another runs', async () => {
    const {component, target, state, onInstall} = await mountDialog(['sample-widget', 'sample-backend']);

    button(target, 'sample-widget').click();

    expect(onInstall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({name: 'sample-widget', version: '1.2.3'}),
    );

    // The page marks the install as running; the running button stays focusable, so it can be pressed again.
    state.installing = 'sample-widget';

    flushSync();
    button(target, 'sample-widget').click();
    button(target, 'sample-backend').click();

    expect(onInstall).toHaveBeenCalledOnce();
    expect(button(target, 'sample-widget').getAttribute('aria-disabled')).toBe('true');
    expect(button(target, 'sample-backend').disabled).toBe(true);

    const action = target.querySelector('[data-name="sample-widget"] .mndw-add__action');
    const spinner = action?.querySelector<MndwSpinner>('.mndw-add__progress mndw-spinner');

    expect(action?.querySelectorAll('mndw-button')).toHaveLength(1);
    expect(spinner?.label).toBe('Downloading and checking the plugin…');
    expect(target.querySelector('[data-name="sample-backend"] mndw-spinner')).toBeNull();

    void unmount(component);
  });

  it('shows the failure of an install under its own row', async () => {
    const {component, target, state} = await mountDialog(['sample-widget', 'sample-backend']);

    state.rowErrors = {'sample-widget': 'It did not work.'};

    flushSync();

    expect(target.querySelector('[data-name="sample-widget"] [role="alert"]')?.textContent).toContain(
      'It did not work.',
    );
    expect(target.querySelector('[data-name="sample-backend"] [role="alert"]')).toBeNull();

    void unmount(component);
  });

  it('says "Installed" for a plugin that is there and gives it no button', async () => {
    const {component, target} = await mountDialog(['sample-current', 'sample-widget']);

    expect(target.querySelector('[data-name="sample-current"] mndw-button')).toBeNull();
    expect(target.querySelector('[data-name="sample-current"]')?.textContent).toContain('Installed');

    void unmount(component);
  });

  it('starts focus in the search, but on a phone on the dialog itself, so the keyboard stays shut', async () => {
    const desk = await mountDialog(golden.plugins.map((row) => row.name));

    expect(desk.target.querySelector('.mndw-add__search')?.hasAttribute('data-overlay-initial-focus')).toBe(true);
    expect(desk.target.querySelector('.mndw-add')?.hasAttribute('data-overlay-initial-focus')).toBe(false);

    void unmount(desk.component);
    vi.stubGlobal('matchMedia', (query: string) => ({matches: query === '(hover: none)'}));

    const phone = await mountDialog(golden.plugins.map((row) => row.name));

    expect(phone.target.querySelector('.mndw-add__search')?.hasAttribute('data-overlay-initial-focus')).toBe(false);
    expect(phone.target.querySelector('.mndw-add')?.getAttribute('tabindex')).toBe('-1');
    expect(phone.target.querySelector('.mndw-add')?.hasAttribute('data-overlay-initial-focus')).toBe(true);

    void unmount(phone.component);
    vi.unstubAllGlobals();
  });

  it('has no search for a short catalog, and labels one for a long one', async () => {
    const short = await mountDialog(['sample-widget', 'sample-backend']);

    expect(short.target.querySelector('.mndw-add__search')).toBeNull();

    void unmount(short.component);

    const long = await mountDialog(golden.plugins.map((row) => row.name));

    expect(golden.plugins.length).toBeGreaterThan(8);
    expect(long.target.querySelector('.mndw-add__search')?.getAttribute('aria-label')).toBe('Search the catalog');

    void unmount(long.component);
  });

  it('filters by the search, and says the number of matches or that there are none in one live region', async () => {
    const {component, target} = await mountDialog(golden.plugins.map((row) => row.name));
    const region = (): string => {
      return [...target.querySelectorAll('[role="status"]')]
        .map((node) => node.textContent?.trim() ?? '')
        .filter((words) => words.startsWith('Found') || words.startsWith('No catalog'))
        .join('|');
    };

    expect(region()).toBe('');

    search(target, 'backend');
    await vi.waitFor(() => expect(listedNames(target)).toEqual(['sample-backend']));
    expect(region()).toBe('Found: 1');

    search(target, 'nothing-like-this');
    await vi.waitFor(() => expect(listedNames(target)).toEqual([]));
    // The visible line is not a second live region: the words are spoken once.
    expect(region()).toBe('No catalog plugins match the search.');
    expect(target.querySelector('p.mndw-add__empty')?.getAttribute('role')).toBeNull();

    void unmount(component);
  });

  it.each(
    [
      ['never', 'The catalog has not been checked yet.'],
      ['not-configured', 'No plugin repository is set up on this device. Set one below.'],
      [
        'unreachable',
        'The device cannot reach the repository. Check the device\'s internet connection and the repository address.',
      ],
      ['tls-roots-missing', 'Install the ca-bundle package.'],
      ['clock-not-set', 'The device clock is not set yet, so the catalog cannot be checked.'],
      ['bad-signature', 'The catalog signature does not match the repository key. The catalog was not used.'],
      ['invalid', 'The repository\'s catalog is damaged or not in the expected form. It was not used.'],
      ['unsupported-format', 'The catalog is in a newer format. Update mndw.'],
      ['older-than-seen', 'The repository offered an older catalog than this device has seen before.'],
    ] as const,
  )('says what the check found for the result %s, in plain words', async (result, words) => {
    const {component, target} = await mountDialog(['sample-widget'], {result, expiresAt: null});
    const notice = target.querySelector('.mndw-add [data-state]');

    expect(notice?.getAttribute('data-state')).toBe(result);
    expect(notice?.textContent).toContain(words);
    expect(target.querySelector('.mndw-add')?.textContent?.toLowerCase()).not.toContain('router');
    // No verified copy is stored, so there is no list to show.
    expect(target.querySelector('.mndw-add__row')).toBeNull();
    expect(target.querySelector('.mndw-add__empty')).toBeNull();

    void unmount(component);
  });

  it('says that the catalog has no plugins when the check went well and the list is empty', async () => {
    const {component, target} = await mountDialog([]);

    expect(target.querySelector('.mndw-add__empty')?.textContent).toContain('The catalog has no plugins to show.');

    void unmount(component);
  });

  it('says nothing about a good check, and shows the list', async () => {
    const {component, target} = await mountDialog(['sample-widget']);

    expect(target.querySelector('.mndw-add [data-state]')).toBeNull();
    expect(target.querySelector('.mndw-add__copy')).toBeNull();
    expect(target.querySelector('.mndw-add__row')).not.toBeNull();

    void unmount(component);
  });

  it('shows the catalog with the date of the stored copy when the device is offline', async () => {
    const {component, target} = await mountDialog(['sample-widget'], {result: 'unreachable'});

    expect(target.querySelector('.mndw-add [data-state="unreachable"]')?.classList).toContain('mndw-alert--warning');
    expect(target.querySelector('.mndw-add__row')).not.toBeNull();
    expect(target.querySelector('.mndw-add__copy')?.textContent).toContain(
      'Showing the last verified catalog, valid until Jun 18, 2027.',
    );

    void unmount(component);
  });

  it.each(['unreachable', 'ok'] as const)(
    'shows the date of a stale stored copy with the warning look, after a %s check, and keeps its list',
    async (result) => {
      const {component, target} = await mountDialog(['sample-widget'], {result, stale: true});
      const line = target.querySelector('.mndw-add [data-copy]');

      expect(line?.textContent).toContain('The stored catalog is out of date. It was valid until Jun 18, 2027.');
      expect(line?.classList).toContain('mndw-alert--warning');
      expect(target.querySelector('.mndw-add__row')).not.toBeNull();

      void unmount(component);
    },
  );

  it('shows the time of the last check, and "Check now" checks again and reads the stored copy once', async () => {
    const {component, target, refreshRepository, getRepositoryCatalog} = await mountDialog(['sample-widget']);
    let finish: (value: unknown) => void = () => undefined;

    expect(target.querySelector('.mndw-add__checked')?.textContent).toContain('Last checked');

    refreshRepository.mockReturnValueOnce(new Promise((resolveCheck) => (finish = resolveCheck)));
    getRepositoryCatalog.mockClear();
    target.querySelector<HTMLElement>('.mndw-add__check-now')?.click();
    flushSync();

    expect(target.querySelector('.mndw-add__checked')?.textContent).toContain('Checking the catalog…');
    await vi.waitFor(() => expect(target.querySelector('.mndw-add__check-now')?.hasAttribute('disabled')).toBe(true));

    finish({});
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledOnce());
    await settle();

    expect(refreshRepository).toHaveBeenCalledTimes(2);
    expect(getRepositoryCatalog).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('says why the stored copy could not be read, and "Retry" reads it again', async () => {
    const {component, target, state, getRepositoryCatalog} = await mountDialog(['sample-widget']);

    getRepositoryCatalog.mockRejectedValueOnce(new Error('no copy'));
    await state.reload();

    await vi.waitFor(() => expect(target.querySelector('.mndw-add [role="alert"]')?.textContent).toContain('no copy'));

    const retry = target.querySelector<HTMLElement>('.mndw-add [role="alert"] mndw-button');

    getRepositoryCatalog.mockClear();
    retry?.click();

    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.mndw-add [role="alert"]')).toBeNull());

    void unmount(component);
  });

  it('says why a check failed, and keeps the list it had', async () => {
    const {component, target, refreshRepository} = await mountDialog(['sample-widget']);

    refreshRepository.mockRejectedValueOnce(new Error('daemon down'));
    target.querySelector<HTMLElement>('.mndw-add__check-now')?.click();

    await vi.waitFor(() =>
      expect(target.querySelector('.mndw-add [role="alert"]')?.textContent).toContain(
        'Could not check the catalog: daemon down',
      )
    );
    expect(target.querySelector('.mndw-add__row')).not.toBeNull();

    void unmount(component);
  });

  it('keeps the setting closed, and asks the daemon for nothing about it, until it is opened', async () => {
    const {component, target} = await mountDialog(['sample-widget']);

    expect(toggle(target).getAttribute('aria-expanded')).toBe('false');
    expect(target.querySelector('.mndw-repository-setting')).toBeNull();

    toggle(target).click();
    flushSync();

    expect(toggle(target).getAttribute('aria-expanded')).toBe('true');
    await vi.waitFor(() => expect(target.querySelector('.mndw-repository-setting')).not.toBeNull());

    void unmount(component);
  });

  it('checks once and reads the catalog once after the setting is saved, even while a check runs', async () => {
    // With no repository set the setting is open, so the form is there to use.
    const {component, target, refreshRepository, getRepositoryCatalog, setRepositorySettings} = await mountDialog(
      ['sample-widget'],
      {result: 'not-configured'},
    );
    let finishFirst: (value: unknown) => void = () => undefined;

    // The new repository's catalog: a different plugin than the old one's.
    getRepositoryCatalog.mockResolvedValue({
      ...golden,
      result: 'ok',
      plugins: golden.plugins.filter((row) => row.name === 'sample-backend'),
    });
    // A check that is still running when the save finishes must not make the new check a no-op.
    refreshRepository.mockReturnValueOnce(new Promise((resolveCheck) => (finishFirst = resolveCheck)));
    target.querySelector<HTMLElement>('.mndw-add__check-now')?.click();
    flushSync();
    await vi.waitFor(() => expect(refreshRepository).toHaveBeenCalledTimes(2));

    refreshRepository.mockClear();
    getRepositoryCatalog.mockClear();

    await fillKeyAndSave(target);
    await vi.waitFor(() => expect(setRepositorySettings).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledOnce());
    await settle();

    // Once means once: not skipped because a check ran, and not repeated.
    expect(refreshRepository).toHaveBeenCalledOnce();
    expect(getRepositoryCatalog).toHaveBeenCalledOnce();
    expect(listedNames(target)).toEqual(['sample-backend']);

    // The old check ends later; it reads the stored catalog once more and the list stays the new one's.
    finishFirst({});
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledTimes(2));
    await settle();

    expect(refreshRepository).toHaveBeenCalledOnce();
    expect(listedNames(target)).toEqual(['sample-backend']);

    void unmount(component);
  });

  it('still checks and reads the catalog once when the setting is closed while it saves', async () => {
    const {component, target, refreshRepository, getRepositoryCatalog, setRepositorySettings} = await mountDialog(
      ['sample-widget'],
      {result: 'not-configured'},
    );
    let finishSave: (value: RepositoryStatus) => void = () => undefined;

    setRepositorySettings.mockReturnValue(new Promise((resolveSave) => (finishSave = resolveSave)));
    refreshRepository.mockClear();
    getRepositoryCatalog.mockClear();

    await fillKeyAndSave(target);
    await vi.waitFor(() => expect(setRepositorySettings).toHaveBeenCalledOnce());

    toggle(target).click();
    flushSync();
    await vi.waitFor(() => expect(target.querySelector('.mndw-repository-setting')).toBeNull());

    finishSave(status);
    await vi.waitFor(() => expect(refreshRepository).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledOnce());
    await settle();

    expect(refreshRepository).toHaveBeenCalledOnce();
    expect(getRepositoryCatalog).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('opens the setting by itself once when no repository is set, and keeps it closed after the user closes it', async () => {
    const {component, target, state, getRepositoryCatalog} = await mountDialog(
      ['sample-widget'],
      {result: 'not-configured'},
    );

    expect(toggle(target).getAttribute('aria-expanded')).toBe('true');
    // An open setting is tall: the whole dialog scrolls then, and the list is not squeezed to a line.
    expect(target.querySelector('.mndw-add')?.classList.contains('mndw-add--setting-open')).toBe(true);

    toggle(target).click();
    flushSync();
    await vi.waitFor(() => expect(target.querySelector('.mndw-repository-setting')).toBeNull());

    // The next read of the same result does not open it again.
    await state.reload();
    await settle();

    expect(getRepositoryCatalog).toHaveBeenCalled();
    expect(toggle(target).getAttribute('aria-expanded')).toBe('false');
    expect(target.querySelector('.mndw-repository-setting')).toBeNull();
    expect(target.querySelector('.mndw-add')?.classList.contains('mndw-add--setting-open')).toBe(false);

    void unmount(component);
  });
});
