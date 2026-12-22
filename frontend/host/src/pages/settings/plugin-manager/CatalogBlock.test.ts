// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {type MndwInput, defineMndwUi} from '@mndw/ui';
import {type Mock, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import {type RepositoryCatalog, decodeRepositoryCatalog} from '../../../services/repository-schema.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import CatalogBlock from './CatalogBlock.svelte';

const {context} = createTestLocaleController();
const golden = decodeRepositoryCatalog(
  JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt/repository-catalog.json'), 'utf8')),
);

interface Mounted {
  component: ReturnType<typeof mount> & {reload: () => Promise<void>};
  target: HTMLElement;
  getRepositoryCatalog: Mock<() => Promise<RepositoryCatalog>>;
  refreshRepository: Mock<() => Promise<unknown>>;
  onInstall: Mock<(name: string, version: string) => Promise<{error?: string}>>;
}

async function mountBlock(
  names: string[],
  props: {busy?: boolean; result?: RepositoryCatalog['result']} = {},
): Promise<Mounted> {
  const catalog: RepositoryCatalog = {
    ...golden,
    result: props.result ?? 'ok',
    plugins: golden.plugins.filter((row) => names.includes(row.name)),
  };
  const getRepositoryCatalog = vi.fn(() => Promise.resolve(catalog));
  const refreshRepository = vi.fn(() => Promise.resolve({}));
  const onInstall = vi.fn((_name: string, _version: string) => Promise.resolve({}));
  const target = document.createElement('div');

  document.body.appendChild(target);

  const client = {getRepositoryCatalog, refreshRepository} as never;
  const component = mount(
    CatalogBlock,
    {
      target,
      context,
      props: {client, busy: props.busy ?? false, onInstall},
    },
  ) as Mounted['component'];

  await vi.waitFor(() => expect(target.querySelector('.mndw-catalog__row, .mndw-catalog__empty')).not.toBeNull());
  await vi.waitFor(() => expect(target.querySelector('.mndw-catalog__check')?.hasAttribute('disabled')).toBe(false));

  return {component, target, getRepositoryCatalog, refreshRepository, onInstall};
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

  it('does not start a second install from the running button, and shows the failure under its row', async () => {
    const {component, target, onInstall} = await mountBlock(['sample-widget']);
    let finish: (outcome: {error?: string}) => void = () => undefined;

    onInstall.mockReturnValue(new Promise((resolveInstall) => (finish = resolveInstall)));
    button(target, 'sample-widget').click();
    flushSync();
    button(target, 'sample-widget').click();

    expect(onInstall).toHaveBeenCalledExactlyOnceWith('sample-widget', '1.2.3');
    expect(button(target, 'sample-widget').getAttribute('aria-disabled')).toBe('true');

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
      ['unreachable', true],
      ['bad-signature', true],
      ['ok', false],
      ['never', false],
      ['not-configured', false],
    ] as const,
  )('shows the "could not be updated" warning for the result %s: %s', async (result, shown) => {
    const {component, target} = await mountBlock(['sample-widget'], {result});

    expect(target.querySelector('.mndw-catalog .mndw-alert--warning') !== null).toBe(shown);

    void unmount(component);
  });
});
