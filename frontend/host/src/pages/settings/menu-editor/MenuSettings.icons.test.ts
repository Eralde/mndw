// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it} from 'vitest';
import {flushSync, unmount} from 'svelte';
import {appState} from '../../../state/app.svelte.js';
import {createMenuKit} from './menu-editor-test-kit.js';

describe('MenuSettings item icons', () => {
  let instance: ReturnType<ReturnType<typeof createMenuKit>['mountSettings']>['instance'] | undefined;

  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    if (instance !== undefined) {
      void unmount(instance);
    }

    instance = undefined;

    document.body.innerHTML = '';
  });

  it('draws one icon in the row of each item, and leaves the name of its buttons as they were', async () => {
    appState.authenticated = false;

    const kit = createMenuKit({stored: null, pages: [['backup', 'Backup']]});

    await kit.menu.load();

    const mounted = kit.mountSettings();

    instance = mounted.instance;

    flushSync();

    const row = (id: string): Element | null => mounted.target.querySelector(`li[data-row-id="${id}"]`);

    const glyph = (id: string): string | undefined => {
      return row(id)?.querySelector<HTMLElement & {name?: string}>('.menu-row__main .item-icon mndw-icon')?.name;
    };

    expect(glyph('host:dashboard')).toBe('layout-dashboard');
    expect(glyph('plugin:backup')).toBeUndefined();
    expect(row('plugin:backup')?.querySelectorAll('.item-icon')).toHaveLength(1);
    expect(
      row('plugin:backup')?.querySelector('[data-control="handle"]')
        ?.getAttribute('aria-label'),
    ).toContain(
      'Backup',
    );
  });
});
