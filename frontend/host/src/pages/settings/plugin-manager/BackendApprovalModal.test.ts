// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import {appState} from '../../../state/app.svelte.js';
import {createHostServices} from '../../../host-services.js';
import {createHostServicesContext} from '../../../host-services-context.js';

import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import {withPendingUpdate} from '../../../testing/plugin-update.js';
import {openApprovalModal} from './approval-modal.js';
import type {CatalogDetails} from './catalog-model.js';
import BackendApprovalModal from './BackendApprovalModal.svelte';

const services = createHostServices({setUiLocale: (locale) => {
  appState.locale = locale;
}});
const {setLocale} = createTestLocaleController(services);

const {openHostModal} = vi.hoisted(() => ({openHostModal: vi.fn()}));

vi.mock('../../../services/overlay/host-overlay.js', () => ({openHostModal}));

const entry: PluginListEntry = {
  type: 'page',
  name: 'network-tools',
  version: '1.0.0',
  label: 'Manifest label',
  entry: 'index.js',
  source: 'upload',
  approval: 'pending',
  enabled: false,
  route: '/network-tools',
  i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
  names: {en: {label: 'Network Tools'}, ru: {label: 'Сетевые инструменты'}},
  backend: {
    routes: {status: {transport: 'http', method: 'GET', path: 'status'}},
  },
};

const registryOrigin = {
  keyId: '0123456789abcdef',
  authorId: 'a-7k2m9x',
  sha256: 'a'.repeat(64),
};

function mountModal(
  close = vi.fn(),
  shown: PluginListEntry = entry,
  details?: CatalogDetails,
): {component: ReturnType<typeof mount>; target: HTMLElement} {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(
    BackendApprovalModal,
    {
      target,
      props: {entry: shown, close, details},
      context: createHostServicesContext(services),
    },
  );

  flushSync();

  return {component, target};
}

describe('BackendApprovalModal', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders declared backend routes', () => {
    const {component, target} = mountModal();

    expect(target.textContent).toContain('Network Tools declares a backend');
    expect(target.textContent).toContain('status: GET status');

    void unmount(component);
  });

  it('shows the plugin id as its own secondary line, in the active locale', async () => {
    const {component, target} = mountModal();
    const id = (): string | undefined =>
      target.querySelector('.mndw-approval__id')?.textContent?.replace(/\s+/g, ' ').trim();

    try {
      expect(id()).toBe('Plugin ID: network-tools');

      await setLocale('ru');
      flushSync();

      expect(id()).toBe('ID плагина: network-tools');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows the repository origin and author on an install from the repository', () => {
    const {component, target} = mountModal(
      vi.fn(),
      {
        ...entry,
        source: 'registry',
        origin: {...registryOrigin, authorName: 'Alpha Team'},
      },
    );

    expect(target.querySelector('.mndw-cap__origin')?.textContent?.trim())
      .toBe('From the plugin repository. Author: Alpha Team.');
    expect(target.querySelector('.mndw-approval__origin')).toBeNull();

    void unmount(component);
  });

  it('shows no origin line on an upload', () => {
    const {component, target} = mountModal();

    expect(target.querySelector('.mndw-cap__origin')).toBeNull();
    expect(target.textContent).not.toContain('From the plugin repository');

    void unmount(component);
  });

  it('shows the version, size, license and source of a plugin from the catalog, the link opened safely', () => {
    const details: CatalogDetails = {
      version: '2.0.0',
      size: 2_777_744,
      license: 'MIT',
      sourceHref: 'https://example.org/plugin',
    };
    const {component, target} = mountModal(vi.fn(), entry, details);
    const line = target.querySelector('.mndw-approval__details');
    const link = line?.querySelector('a');

    expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Version 2.0.0 2.6 MB License: MIT Source');
    expect(link?.getAttribute('href')).toBe('https://example.org/plugin');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link?.classList.contains('mndw-link')).toBe(true);

    void unmount(component);
  });

  it('leaves out the size and the link the catalog does not have, and the whole line for a plugin from a file', () => {
    const bare = mountModal(vi.fn(), entry, {version: '2.0.0', size: undefined, license: 'MIT', sourceHref: undefined});

    expect(bare.target.querySelector('.mndw-approval__details')?.textContent?.replace(/\s+/g, ' ').trim())
      .toBe('Version 2.0.0 License: MIT');
    expect(bare.target.querySelector('.mndw-approval__details a')).toBeNull();

    void unmount(bare.component);

    const file = mountModal();

    expect(file.target.querySelector('.mndw-approval__details')).toBeNull();

    void unmount(file.component);
  });

  it('returns approval result from action buttons', () => {
    const close = vi.fn();
    const {component, target} = mountModal(close);

    target.querySelector<HTMLButtonElement>('.mndw-approval__approve')?.click();
    expect(close).toHaveBeenLastCalledWith('approve');

    target.querySelector<HTMLButtonElement>('.mndw-approval__deny')?.click();
    expect(close).toHaveBeenLastCalledWith('deny');

    void unmount(component);
  });

  it('localizes the approval modal title', async () => {
    const close = vi.fn();

    openHostModal.mockReturnValue({
      closed: Promise.resolve({result: undefined}),
      close,
    });

    try {
      await openApprovalModal(services, entry);
      expect(openHostModal).toHaveBeenLastCalledWith(
        expect.anything(),
        BackendApprovalModal,
        expect.objectContaining({title: 'Approve backend for “Network Tools”'}),
      );

      await services.locale.setLocale('ru');
      await openApprovalModal(services, entry);
      expect(openHostModal).toHaveBeenLastCalledWith(
        expect.anything(),
        BackendApprovalModal,
        expect.objectContaining({title: 'Подтвердить серверную часть для «Сетевые инструменты»'}),
      );
    } finally {
      await services.locale.setLocale('en');
      openHostModal.mockReset();
    }
  });

  it('updates modal labels after a locale commit', async () => {
    const {component, target} = mountModal();
    const text = (): string => target.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const warningParagraphs = (): (string | undefined)[] =>
      [
        ...(target.querySelector('[role="note"]')?.querySelectorAll('p') ?? []),
      ].map((paragraph) => paragraph.textContent?.trim());

    try {
      expect(text()).toContain('Network Tools declares a backend. Review its capabilities before approving.');
      expect(warningParagraphs()).toEqual([
        'Plugins run with full access.',
        'A plugin page runs in this dashboard and can call the device API; if it has a backend, that backend runs on the device as root.',
        'Manifest capabilities describe what the plugin asks for; they are not a sandbox. Install plugins only from authors you trust.',
      ]);
      expect(text()).toContain('Deny');
      expect(text()).toContain('Approve');

      await setLocale('ru');
      flushSync();

      expect(text()).toContain(
        'Сетевые инструменты объявляет серверную часть. Проверьте её возможности перед подтверждением.',
      );
      expect(warningParagraphs()).toEqual([
        'Плагины работают с полным доступом.',
        'Страница плагина работает внутри mndw и может вызывать API устройства; если у плагина есть серверная часть, она запускается на устройстве с правами root.',
        'Доступы в манифесте описывают запросы плагина, но не изолируют его. Устанавливайте плагины только от авторов, которым доверяете.',
      ]);
      expect(text()).toContain('Отклонить');
      expect(text()).toContain('Подтвердить');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('returns undefined without opening modal for an already aborted signal', async () => {
    const controller = new AbortController();

    controller.abort();

    await expect(openApprovalModal(services, entry, controller.signal)).resolves.toBeUndefined();
    expect(openHostModal).not.toHaveBeenCalled();
  });

  it('returns undefined and closes active modal when approval signal aborts', async () => {
    let resolveClosed: ((event: {result: 'approve' | 'deny' | undefined}) => void) | undefined;
    const closed = new Promise<{result: 'approve' | 'deny' | undefined}>((resolve) => {
      resolveClosed = resolve;
    });
    const close = vi.fn((result: 'approve' | 'deny' | undefined) => resolveClosed?.({result}));

    openHostModal.mockReturnValue({closed, close});

    const controller = new AbortController();
    const approval = openApprovalModal(services, entry, controller.signal);

    controller.abort();

    await expect(approval).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledWith(undefined);
  });

  it('removes abort listener after modal closes', async () => {
    let resolveClosed: ((event: {result: 'approve' | 'deny' | undefined}) => void) | undefined;
    const closed = new Promise<{result: 'approve' | 'deny' | undefined}>((resolve) => {
      resolveClosed = resolve;
    });
    const close = vi.fn((result: 'approve' | 'deny' | undefined) => resolveClosed?.({result}));

    openHostModal.mockReturnValue({closed, close});

    const controller = new AbortController();
    const approval = openApprovalModal(services, entry, controller.signal);

    close('approve');
    await expect(approval).resolves.toBe('approve');
    controller.abort();

    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('BackendApprovalModal for a plugin without a backend', () => {
  const withoutBackend: PluginListEntry = {
    ...entry,
    name: 'clock-face',
    label: 'Clock face',
    names: {en: {label: 'Clock face'}, ru: {label: 'Циферблат'}},
    capabilities: ['events:wan'],
    backend: {routes: {}},
  };

  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows the warning and the capabilities, and does not say the plugin declares a backend', () => {
    const {component, target} = mountModal(vi.fn(), withoutBackend);
    const text = target.textContent?.replace(/\s+/g, ' ') ?? '';

    expect(text).toContain('Clock face wants to run in mndw. Review what it asks for before approving.');
    expect(text).toContain('Plugins run with full access.');
    expect(text).toContain('events:wan');
    expect(target.querySelector('.mndw-approval__declaration')?.textContent).not.toMatch(/backend/i);
    expect(target.querySelector('.mndw-cap__kind')).toBeNull();
    expect(target.querySelector('.mndw-cap__runtime')).toBeNull();

    void unmount(component);
  });

  it('keeps the backend wording for a plugin that declares one', () => {
    const {component, target} = mountModal(vi.fn(), {...withoutBackend, review: {kind: 'exec'}});

    expect(target.textContent).toContain('Clock face declares a backend');

    void unmount(component);
  });

  it('names the plugin in the title in both languages, without "backend"', async () => {
    openHostModal.mockReturnValue({closed: Promise.resolve({result: undefined}), close: vi.fn()});

    try {
      await openApprovalModal(services, withoutBackend);
      expect(openHostModal).toHaveBeenLastCalledWith(
        expect.anything(),
        BackendApprovalModal,
        expect.objectContaining({title: 'Approve “Clock face”'}),
      );

      await services.locale.setLocale('ru');
      await openApprovalModal(services, withoutBackend);
      expect(openHostModal).toHaveBeenLastCalledWith(
        expect.anything(),
        BackendApprovalModal,
        expect.objectContaining({title: 'Подтвердить «Циферблат»'}),
      );
    } finally {
      await services.locale.setLocale('en');
      openHostModal.mockReset();
    }
  });

  it('returns the decision of the buttons', () => {
    const close = vi.fn();
    const {component, target} = mountModal(close, withoutBackend);

    target.querySelector<HTMLButtonElement>('.mndw-approval__approve')?.click();
    expect(close).toHaveBeenLastCalledWith('approve');

    target.querySelector<HTMLButtonElement>('.mndw-approval__deny')?.click();
    expect(close).toHaveBeenLastCalledWith('deny');

    void unmount(component);
  });
});

describe('BackendApprovalModal update mode', () => {
  const installed: PluginListEntry = {...entry, approval: 'approved', enabled: true};
  const text = (target: HTMLElement): string => target.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const titleFor = async (shown: PluginListEntry): Promise<string> => {
    openHostModal.mockReturnValue({closed: Promise.resolve({result: undefined}), close: vi.fn()});

    await openApprovalModal(services, shown);

    return (openHostModal.mock.lastCall?.[2] as {title: string}).title;
  };

  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';

    openHostModal.mockReset();
  });

  it.each([
    ['1.0.0', '1.1.0', 'Update “Network Tools”: 1.0.0 → 1.1.0'],
    ['1.1.0', '1.0.0', 'Downgrade “Network Tools”: 1.1.0 → 1.0.0'],
    ['1.0.0', '1.0.0', 'Reinstall “Network Tools” 1.0.0'],
    ['1.0.0', '1.0.0-rc.1', 'Update “Network Tools”: 1.0.0 → 1.0.0-rc.1'],
  ])('titles an update from %s to %s', async (from, to, title) => {
    expect(await titleFor(withPendingUpdate({...installed, version: from}, {version: to}))).toBe(title);
  });

  it.each([
    ['1.0.0', '1.1.0', 'Обновить «Сетевые инструменты»: 1.0.0 → 1.1.0'],
    ['1.1.0', '1.0.0', 'Понижение версии «Сетевые инструменты»: 1.1.0 → 1.0.0'],
    ['1.0.0', '1.0.0', 'Переустановка «Сетевые инструменты» 1.0.0'],
  ])('puts the plugin name in quotes in the Russian title of an update from %s to %s', async (from, to, title) => {
    await services.locale.setLocale('ru');

    try {
      expect(await titleFor(withPendingUpdate({...installed, version: from}, {version: to}))).toBe(title);
    } finally {
      await services.locale.setLocale('en');
    }
  });

  it('lists what changed, including the files the backend can read, and asks for approval', () => {
    const shown = withPendingUpdate(
      installed,
      {
        changes: {
          needsApproval: true,
          backendFiles: false,
          otherFiles: true,
          backendSettings: ['command', 'packages'],
          addedCapabilities: ['exec:./probe'],
          removedCapabilities: ['persistent-rci-session:read'],
        },
        entry: {
          capabilities: ['exec:./probe'],
          backend: {routes: {export: {transport: 'http', method: 'POST', path: 'export'}}},
        },
      },
    );
    const {component, target} = mountModal(vi.fn(), shown);

    expect(text(target)).toContain('Other plugin files changed; this backend can read them');
    expect(text(target)).not.toContain('Backend program changed');
    expect(text(target)).toContain('Backend settings changed: command, system packages');
    expect(text(target)).toContain('New capabilities: runs its own program: probe');
    expect(text(target)).toContain('Capabilities removed: persistent-rci-session:read');
    expect(target.querySelector('[role="note"]')?.textContent).toContain('Plugins run with full access.');
    expect(text(target)).toContain('Approve update');
    expect(text(target)).toContain('Decline');
    // The operator approves the staged version, so its routes are reviewed, not the installed version's.
    expect(text(target)).toContain('export: POST export');
    expect(text(target)).not.toContain('status: GET status');

    void unmount(component);
  });

  it('shows no risk warning and offers a plain confirmation when nothing the backend runs changed', () => {
    const close = vi.fn();
    const shown = withPendingUpdate(
      installed,
      {
        needsApproval: false,
        changes: {needsApproval: false, backendFiles: false, otherFiles: false},
      },
    );
    const {component, target} = mountModal(close, shown);

    expect(target.querySelector('.mndw-plugin-risk-warning')).toBeNull();
    expect(text(target)).not.toContain('What changed');
    expect(text(target)).toContain('Update');
    expect(text(target)).toContain('Decline');
    expect(text(target)).not.toContain('Cancel');
    expect(text(target)).not.toContain('status: GET status');

    target.querySelector<HTMLButtonElement>('.mndw-approval__approve')?.click();
    expect(close).toHaveBeenLastCalledWith('approve');

    void unmount(component);
  });

  it('renders no empty list when only capabilities changed, and puts the name where the language wants it', async () => {
    const shown = withPendingUpdate(
      installed,
      {
        changes: {needsApproval: true, backendFiles: false, otherFiles: false,
          addedCapabilities: ['persistent-rci-session:read']},
      },
    );
    const {component, target} = mountModal(vi.fn(), shown);

    try {
      expect(target.querySelector('.mndw-update-changes__list')).toBeNull();
      expect(target.querySelector('.mndw-update-changes__added')).not.toBeNull();

      await setLocale('ru');
      flushSync();

      expect(target.querySelector('.mndw-approval__declaration')?.textContent?.replace(/\s+/g, ' ').trim())
        .toMatch(/^Для Сетевые инструменты есть обновление/);
      expect(target.querySelector('.mndw-approval__declaration strong')?.textContent).toBe('Сетевые инструменты');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows the staged repository origin in update dialogs, review and plain confirm', () => {
    const review = withPendingUpdate(
      installed,
      {
        entry: {source: 'registry', origin: {...registryOrigin, authorName: 'Alpha Team'}},
      },
    );
    const first = mountModal(vi.fn(), review);

    expect(first.target.querySelector('.mndw-cap__origin')?.textContent?.trim())
      .toBe('From the plugin repository. Author: Alpha Team.');
    expect(first.target.querySelector('.mndw-approval__origin')).toBeNull();
    void unmount(first.component);
    document.body.innerHTML = '';

    const confirm = withPendingUpdate(
      installed,
      {
        needsApproval: false,
        changes: {needsApproval: false, backendFiles: false, otherFiles: false},
        entry: {source: 'registry', origin: {...registryOrigin, authorName: 'Alpha Team'}},
      },
    );
    const second = mountModal(vi.fn(), confirm);

    expect(second.target.querySelector('.mndw-approval__origin')?.textContent?.trim())
      .toBe('From the plugin repository. Author: Alpha Team.');
    expect(second.target.querySelector('.mndw-cap__origin')).toBeNull();

    void unmount(second.component);
  });

  it.each(
    [
      [
        'authorChanged',
        'The author of this plugin changed. Review the update as if it were a new plugin.',
      ],
      [
        'sourceChanged',
        'This update comes from another source than the installed version. Review it fully.',
      ],
    ] as const,
  )('shows the %s reason line with the full review', (flag, line) => {
    const shown = withPendingUpdate(
      installed,
      {
        needsApproval: true,
        changes: {needsApproval: true, backendFiles: false, otherFiles: false, [flag]: true},
      },
    );
    const {component, target} = mountModal(vi.fn(), shown);

    expect(target.querySelector('.mndw-update-changes__warning')?.textContent).toContain(line);
    expect(target.querySelector('.mndw-plugin-risk-warning')).not.toBeNull();
    expect(target.querySelector('.mndw-approval__approve')?.textContent?.trim()).toBe('Approve update');

    void unmount(component);
  });

  it.each(
    [
      ['backendFiles', true, false, 'Backend program changed', 'Other plugin files changed'],
      ['otherFiles', false, true, 'Other plugin files changed', 'Backend program changed'],
    ] as const,
  )(
    'lists %s in a plain confirmation without the review styling',
    (_, backendFiles, otherFiles, shownLine, hiddenLine) => {
      const shown = withPendingUpdate(
        installed,
        {
          needsApproval: false,
          changes: {needsApproval: false, backendFiles, otherFiles},
        },
      );
      const {component, target} = mountModal(vi.fn(), shown);

      expect(text(target)).toContain(shownLine);
      expect(text(target)).not.toContain(hiddenLine);
      expect(target.querySelector('.mndw-plugin-risk-warning')).toBeNull();
      expect(target.querySelector('.mndw-cap')).toBeNull();
      expect(target.querySelector('.mndw-approval__approve')?.textContent?.trim()).toBe('Update');

      void unmount(component);
    },
  );

  it('warns that a downgrade may not read newer data', () => {
    const {component, target} = mountModal(vi.fn(), withPendingUpdate({...installed, version: '2.0.0'}));

    expect(text(target)).toContain('This is an older version.');

    void unmount(component);
  });
});
