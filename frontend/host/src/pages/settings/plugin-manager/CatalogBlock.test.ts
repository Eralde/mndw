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
import CatalogBlock from './CatalogBlock.svelte';
import catalogSource from './CatalogBlock.svelte?raw';

const {context} = createTestLocaleController();
const golden = decodeRepositoryCatalog(
  JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt/repository-catalog.json'), 'utf8')),
);

const status = decodeRepositoryStatus(
  JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt/repository-status.json'), 'utf8')),
);

interface Mounted {
  component: ReturnType<typeof mount> & {reload: () => Promise<void>};
  target: HTMLElement;
  getRepositoryCatalog: Mock<() => Promise<RepositoryCatalog>>;
  refreshRepository: Mock<() => Promise<unknown>>;
  setRepositorySettings: Mock<(settings: unknown) => Promise<RepositoryStatus>>;
  onInstall: Mock<(name: string, version: string) => Promise<{error?: string}>>;
  onChecked: Mock<() => void>;
}

async function mountBlock(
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
  const onInstall = vi.fn((_name: string, _version: string) => Promise.resolve({}));
  const onChecked = vi.fn();
  const target = document.createElement('div');

  document.body.appendChild(target);

  const client = {
    getRepositoryCatalog,
    refreshRepository,
    getRepository: vi.fn(() => Promise.resolve(status)),
    setRepositorySettings,
  } as never;
  const component = mount(
    CatalogBlock,
    {
      target,
      context,
      props: {client, busy: props.busy ?? false, onInstall, onChecked},
    },
  ) as Mounted['component'];

  await vi.waitFor(() =>
    expect(target.querySelector('.mndw-catalog__row, .mndw-catalog__empty, [data-state]')).not.toBeNull()
  );
  await vi.waitFor(() => expect(target.querySelector('.mndw-catalog__check')?.hasAttribute('disabled')).toBe(false));

  return {component, target, getRepositoryCatalog, refreshRepository, setRepositorySettings, onInstall, onChecked};
}

const settle = (): Promise<void> => new Promise((resolveSettle) => setTimeout(resolveSettle, 50));

const listedNames = (target: HTMLElement): string[] => {
  return [...target.querySelectorAll<HTMLElement>('.mndw-catalog__row')].map((row) => row.dataset.name ?? '');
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
  return target.querySelector(`[data-name="${name}"] .mndw-catalog__install`) as HTMLElement & {disabled: boolean};
};

describe('CatalogBlock', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('asks the repository once on open, and reload() only reads the stored copy', async () => {
    const {component, target, refreshRepository, getRepositoryCatalog} = await mountBlock(['sample-widget']);

    expect(refreshRepository).toHaveBeenCalledOnce();

    getRepositoryCatalog.mockClear();
    await component.reload();

    expect(getRepositoryCatalog).toHaveBeenCalledOnce();
    expect(refreshRepository).toHaveBeenCalledOnce();

    void unmount(component);
    target.remove();
  });

  it('tells the parent once when a check finishes, and not when the check could not run or a read repeats', async () => {
    const {component, target, refreshRepository, onChecked} = await mountBlock(['sample-widget']);

    await vi.waitFor(() => expect(onChecked).toHaveBeenCalledOnce());
    await component.reload();

    expect(onChecked).toHaveBeenCalledOnce();

    refreshRepository.mockRejectedValueOnce(new Error('daemon down'));
    target.querySelector<HTMLElement>('.mndw-catalog__check')?.click();
    await vi.waitFor(() => expect(refreshRepository).toHaveBeenCalledTimes(2));
    await settle();

    expect(onChecked).toHaveBeenCalledOnce();

    target.querySelector<HTMLElement>('.mndw-catalog__check')?.click();
    await vi.waitFor(() => expect(onChecked).toHaveBeenCalledTimes(2));

    void unmount(component);
    target.remove();
  });

  it('leaves the full-access warning to the page above the upload block', async () => {
    const {component, target} = await mountBlock(['sample-widget', 'sample-backend']);

    expect(target.querySelector('.mndw-plugin-risk-warning')).toBeNull();

    void unmount(component);
    target.remove();
  });

  it('turns every install button off while another upload or install runs', async () => {
    const {component} = await mountBlock(['sample-widget', 'sample-backend'], {busy: true});

    expect(button(document.body, 'sample-widget').disabled).toBe(true);
    expect(button(document.body, 'sample-backend').disabled).toBe(true);

    void unmount(component);
  });

  it('names each button by its plugin, adds the reason to a disabled one, and heads each row', async () => {
    const {component, target} = await mountBlock(['sample-widget', 'sample-new']);
    const description = (name: string): string | null => {
      return button(target, name).shadowRoot?.querySelector('button')?.getAttribute('aria-description') ?? null;
    };

    expect(button(target, 'sample-widget').getAttribute('aria-describedby')).toBe('mndw-catalog-label-sample-widget');
    expect(button(target, 'sample-new').getAttribute('aria-describedby')).toBe(
      'mndw-catalog-label-sample-new mndw-catalog-note-sample-new',
    );
    await vi.waitFor(() => expect(description('sample-widget')).toBe('Sample widget'));
    await vi.waitFor(() => expect(description('sample-new')).toBe('Sample new Needs mndw 0.9 or newer.'));
    expect(button(target, 'sample-new').disabled).toBe(true);
    expect(target.querySelector('h4#mndw-catalog-label-sample-widget')?.textContent?.trim()).toBe('Sample widget');

    void unmount(component);
  });

  it('reserves a fixed action slot for the install spinner and keeps its label only as the accessible name', () => {
    expect(catalogSource).toMatch(
      /\.mndw-catalog__progress\s*\{[^}]*width:\s*var\(--mndw-space-4\);[^}]*height:\s*var\(--mndw-space-4\);/s,
    );

    const spinnerRule = catalogSource.match(/\.mndw-catalog__spinner\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(spinnerRule).not.toMatch(/display:\s*block/);
    expect(catalogSource).toMatch(/\.mndw-catalog__spinner::part\(label\)\s*\{\s*display:\s*none;\s*\}/);
  });

  it('does not start a second install from the running button, and shows the failure under its row', async () => {
    const {component, target, onInstall} = await mountBlock(['sample-widget']);
    let finish: (outcome: {error?: string}) => void = () => undefined;

    onInstall.mockReturnValue(new Promise((resolveInstall) => (finish = resolveInstall)));
    button(target, 'sample-widget').click();
    flushSync();
    button(target, 'sample-widget').click();

    expect(onInstall).toHaveBeenCalledExactlyOnceWith('sample-widget', '1.2.3');
    expect(button(target, 'sample-widget').getAttribute('aria-disabled')).toBe('true');

    const action = target.querySelector('[data-name="sample-widget"] .mndw-catalog__action');
    const spinner = action?.querySelector<MndwSpinner>('.mndw-catalog__progress mndw-spinner');

    expect(action?.querySelectorAll('mndw-button')).toHaveLength(1);
    expect(spinner?.label).toBe('Downloading and checking the plugin…');

    finish({error: 'It did not work.'});
    await vi.waitFor(() =>
      expect(target.querySelector('[data-name="sample-widget"] [role="alert"]')?.textContent).toContain(
        'It did not work.',
      )
    );
    expect(button(target, 'sample-widget').hasAttribute('aria-disabled')).toBe(false);

    void unmount(component);
  });

  it('labels the search, filters by it, and renders the source as a kit link and the backend as an info badge', async () => {
    const {component, target} = await mountBlock(['sample-widget', 'sample-backend']);
    const search = target.querySelector<MndwInput>('.mndw-catalog__search');

    expect(search?.getAttribute('aria-label')).toBe('Search the catalog');
    expect(target.querySelector('.mndw-catalog__row a')?.classList.contains('mndw-link')).toBe(true);
    expect(target.querySelector('[data-name="sample-backend"] .mndw-badge--info')).not.toBeNull();
    expect(target.querySelector('[data-name="sample-widget"] .mndw-badge--info')).toBeNull();

    if (search !== null) {
      search.value = 'backend';

      search.dispatchEvent(new Event('input', {bubbles: true}));
      flushSync();
    }

    await vi.waitFor(() => expect(target.querySelectorAll('.mndw-catalog__row')).toHaveLength(1));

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
    const {component, target} = await mountBlock(['sample-widget'], {result, expiresAt: null});
    const notice = target.querySelector('.mndw-catalog [data-state]');

    expect(notice?.getAttribute('data-state')).toBe(result);
    expect(notice?.textContent).toContain(words);
    expect(target.querySelector('.mndw-catalog')?.textContent?.toLowerCase()).not.toContain('router');
    // No verified copy is stored, so there is no list to show.
    expect(target.querySelector('.mndw-catalog__row')).toBeNull();
    expect(target.querySelector('.mndw-catalog__empty')).toBeNull();

    void unmount(component);
  });

  it('keeps the setting closed, and asks the daemon for nothing about it, until it is opened', async () => {
    const {component, target} = await mountBlock(['sample-widget']);

    expect(target.querySelector('.mndw-catalog__setting')?.hasAttribute('open')).toBe(false);
    expect(target.querySelector('.mndw-repository-setting')).toBeNull();

    void unmount(component);
  });

  it('says nothing about a good check, and shows the list', async () => {
    const {component, target} = await mountBlock(['sample-widget']);

    expect(target.querySelector('.mndw-catalog [data-state]')).toBeNull();
    expect(target.querySelector('.mndw-catalog__copy')).toBeNull();
    expect(target.querySelector('.mndw-catalog__row')).not.toBeNull();

    void unmount(component);
  });

  it('shows the catalog with the date of the stored copy when the device is offline', async () => {
    const {component, target} = await mountBlock(['sample-widget'], {result: 'unreachable'});

    expect(target.querySelector('.mndw-catalog [data-state="unreachable"]')?.classList).toContain(
      'mndw-alert--warning',
    );
    expect(target.querySelector('.mndw-catalog__row')).not.toBeNull();
    expect(target.querySelector('.mndw-catalog__copy')?.textContent).toContain(
      'Showing the last verified catalog, valid until Jun 18, 2027.',
    );

    void unmount(component);
  });

  it.each(['unreachable', 'ok'] as const)(
    'shows the date of a stale stored copy with the warning look, after a %s check, and keeps its list',
    async (result) => {
      const {component, target} = await mountBlock(['sample-widget'], {result, stale: true});
      const line = target.querySelector('.mndw-catalog [data-copy]');

      expect(line?.textContent).toContain('The stored catalog is out of date. It was valid until Jun 18, 2027.');
      expect(line?.classList).toContain('mndw-alert--warning');
      expect(target.querySelector('.mndw-catalog__row')).not.toBeNull();

      void unmount(component);
    },
  );

  it('checks once and reads the catalog once after the setting is saved, even while a check runs', async () => {
    // With no repository set the setting is open, so the form is there to use.
    const {component, target, refreshRepository, getRepositoryCatalog, setRepositorySettings} = await mountBlock(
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
    target.querySelector<HTMLElement>('.mndw-catalog__check')?.click();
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

  it('tells the parent only for the latest check when a saved setting checks while another check runs', async () => {
    const {component, target, refreshRepository, getRepositoryCatalog, setRepositorySettings, onChecked} =
      await mountBlock(
        ['sample-widget'],
        {result: 'not-configured'},
      );
    let finishFirst: (value: unknown) => void = () => undefined;

    await vi.waitFor(() => expect(onChecked).toHaveBeenCalledOnce());
    refreshRepository.mockReturnValueOnce(new Promise((resolveCheck) => (finishFirst = resolveCheck)));
    target.querySelector<HTMLElement>('.mndw-catalog__check')?.click();
    await vi.waitFor(() => expect(refreshRepository).toHaveBeenCalledTimes(2));

    await fillKeyAndSave(target);
    await vi.waitFor(() => expect(setRepositorySettings).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(onChecked).toHaveBeenCalledTimes(2));
    await settle();

    getRepositoryCatalog.mockClear();
    finishFirst({});
    await vi.waitFor(() => expect(getRepositoryCatalog).toHaveBeenCalledOnce());
    await settle();

    expect(onChecked).toHaveBeenCalledTimes(2);

    void unmount(component);
  });

  it('still checks and reads the catalog once when the setting is closed while it saves', async () => {
    const {component, target, refreshRepository, getRepositoryCatalog, setRepositorySettings} = await mountBlock(
      ['sample-widget'],
      {result: 'not-configured'},
    );
    let finishSave: (value: RepositoryStatus) => void = () => undefined;

    setRepositorySettings.mockReturnValue(new Promise((resolveSave) => (finishSave = resolveSave)));
    refreshRepository.mockClear();
    getRepositoryCatalog.mockClear();

    await fillKeyAndSave(target);
    await vi.waitFor(() => expect(setRepositorySettings).toHaveBeenCalledOnce());

    const details = target.querySelector<HTMLDetailsElement>('.mndw-catalog__setting');

    if (details !== null) {
      details.open = false;

      details.dispatchEvent(new Event('toggle'));
    }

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
    const {component, target, getRepositoryCatalog} = await mountBlock(['sample-widget'], {result: 'not-configured'});
    const details = (): HTMLDetailsElement | null => target.querySelector('.mndw-catalog__setting');

    expect(details()?.hasAttribute('open')).toBe(true);

    const input = details();

    if (input !== null) {
      input.open = false;

      input.dispatchEvent(new Event('toggle'));
    }

    flushSync();
    await vi.waitFor(() => expect(target.querySelector('.mndw-repository-setting')).toBeNull());

    // The next read of the same result does not open it again.
    await component.reload();
    await settle();

    expect(getRepositoryCatalog).toHaveBeenCalled();
    expect(details()?.hasAttribute('open')).toBe(false);
    expect(target.querySelector('.mndw-repository-setting')).toBeNull();

    void unmount(component);
  });
});
