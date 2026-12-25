// @vitest-environment happy-dom
import {MNDW_ICON_NAMES} from '@mndw/ui';
import {describe, expect, it} from 'vitest';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import {CURATED_MENU_ICONS, KNOWN_MENU_ICONS} from './menu-icons.js';
import {isMenuIconRef} from './menu-layout.js';

describe('curated menu icons', () => {
  it.each(CURATED_MENU_ICONS)('%s is drawn by @mndw/ui, can be stored and has a name in both languages', (name) => {
    expect(MNDW_ICON_NAMES).toContain(name);
    expect(isMenuIconRef(name)).toBe(true);
    expect(enCatalog.settings['menu-editor'].icon[name]).toBeTruthy();
    expect(ruCatalog.settings['menu-editor'].icon[name]).toBeTruthy();
  });

  it('lists every icon once, and the known set is exactly the list', () => {
    expect(new Set(CURATED_MENU_ICONS).size).toBe(CURATED_MENU_ICONS.length);
    expect([...KNOWN_MENU_ICONS]).toEqual([...CURATED_MENU_ICONS]);
  });
});
