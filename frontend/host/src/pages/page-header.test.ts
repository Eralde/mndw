// @vitest-environment happy-dom
import {type MndwButton, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createOverlayRuntime} from '../services/overlay/overlay-manager.svelte.js';
import {type PageHeader, calculatePageHeaderMeasurement, createPageHeader} from './page-header.js';
import {clearPageTitleOverride, getPageTitleOverride} from './page-title.svelte.js';

const headers: PageHeader[] = [];

function createHeader(): {
  header: HTMLElement;
  title: HTMLHeadingElement;
  afterTitle: HTMLElement;
  end: HTMLElement;
  pageHeader: PageHeader;
} {
  const header = document.createElement('header');
  const title = document.createElement('h1');
  const afterTitle = document.createElement('div');
  const end = document.createElement('div');

  title.textContent = 'Page title';

  header.append(title, afterTitle, end);
  document.body.append(header);

  const pageHeader = createPageHeader({
    header,
    title,
    afterTitle,
    end,
    hostT: (key): string => key === 'dashboard.more-actions' ? 'More actions' : key,
    overlayRuntime: createOverlayRuntime(),
  });

  headers.push(pageHeader);

  return {header, title, afterTitle, end, pageHeader};
}

beforeEach(() => {
  defineMndwUi();
});

afterEach(() => {
  for (const header of headers.splice(0)) {
    header.dispose();
  }

  clearPageTitleOverride('page-a');
  clearPageTitleOverride('page-b');
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('createPageHeader', () => {
  it('creates actions at the end and allows an after-title slot beside them', () => {
    const {title, end, afterTitle, pageHeader} = createHeader();
    const mount = pageHeader.createMount('page-a');

    mount.setActions([{id: 'refresh', icon: 'refresh-cw', label: 'Refresh', onClick: (): void => {}}]);

    const actions = end.querySelector<HTMLElement>('.mndw-page-frame__actions');
    const slot = mount.useHeaderSlot('after-title');

    expect(actions?.getAttribute('role')).toBe('group');
    expect(actions?.getAttribute('aria-labelledby')).toBe(title.id);
    expect(actions?.hidden).toBe(false);
    expect(slot.parentElement).toBe(afterTitle);
    expect(slot.className).toBe('mndw-page-frame__slot mndw-page-frame__slot--after-title');
  });

  it('uses icon-only actions for page headers at narrow widths', () => {
    vi.stubGlobal('matchMedia', () => ({matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()}));

    const {end, pageHeader} = createHeader();
    const mount = pageHeader.createMount('page-a');

    mount.setActions([{id: 'refresh', icon: 'refresh-cw', label: 'Refresh', showLabel: true, onClick: (): void => {}}]);

    const button = end.querySelector<HTMLElement>('mndw-button');

    expect(button?.querySelector('.mndw-header-action__label')).toBeNull();
    expect(button?.getAttribute('aria-label')).toBe('Refresh');
  });

  it('draws the actions, a pressed one and the more button with a border', async () => {
    const {end, header, title, pageHeader} = createHeader();

    // The title is 100px, the header 220px and every button 40px: one action and the "⋯" button fit, not two.
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(() => [{width: 100}] as unknown as DOMRectList);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function(this: Element) {
      return {width: this === header ? 220 : 40} as DOMRect;
    });

    const mount = pageHeader.createMount('page-a');
    const actions = [
      {id: 'first', icon: 'refresh-cw', label: 'First', onClick: (): void => {}},
      {id: 'second', icon: 'trash', label: 'Second', onClick: (): void => {}},
      {id: 'third', icon: 'download', label: 'Third', onClick: (): void => {}},
    ];

    for (const pressed of [undefined, true]) {
      mount.setActions(actions.map((action, index) => index === 0 ? {...action, pressed} : action));

      await vi.waitFor(() => {
        expect(end.querySelectorAll('mndw-button')).toHaveLength(2);
      });

      const variants = [...end.querySelectorAll<MndwButton>('mndw-button')].map((button) => button.variant);

      expect(variants).toEqual(['secondary', 'secondary']);
    }

    expect(title.style.whiteSpace).toBe('');
    vi.restoreAllMocks();
  });

  it('keeps room for the whole title on one line when the title is wrapped', async () => {
    const {end, header, title, pageHeader} = createHeader();

    // The title is 100px on one line and 50px when it wraps; the header has no room for the title and both buttons.
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(() =>
      (title.style.whiteSpace === 'nowrap' ? [{width: 100}] : [{width: 50}, {width: 50}]) as unknown as DOMRectList
    );
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function(this: Element) {
      return {width: this === header ? 180 : 40} as DOMRect;
    });

    const mount = pageHeader.createMount('page-a');

    mount.setActions([
      {id: 'refresh', icon: 'refresh-cw', label: 'Refresh', onClick: (): void => {}},
      {id: 'remove', icon: 'trash', label: 'Remove', onClick: (): void => {}},
    ]);

    await vi.waitFor(() => {
      expect([...end.querySelectorAll('mndw-button')].map((button) => button.getAttribute('aria-label')))
        .toEqual(['More actions']);
    });
    expect(title.style.whiteSpace).toBe('');

    vi.restoreAllMocks();
  });

  it('creates the end slot beside the after-title slot', () => {
    const {end, afterTitle, pageHeader} = createHeader();
    const mount = pageHeader.createMount('page-a');

    const endSlot = mount.useHeaderSlot('end');
    const afterTitleSlot = mount.useHeaderSlot('after-title');

    expect(endSlot.parentElement).toBe(end);
    expect(endSlot.className).toBe('mndw-page-frame__slot mndw-page-frame__slot--end');
    expect(afterTitleSlot.parentElement).toBe(afterTitle);
  });

  it('sets the theme on both slots and removes them on clear without removing their children', () => {
    const {pageHeader} = createHeader();
    const mount = pageHeader.createMount('page-a');
    const endSlot = mount.useHeaderSlot('end');
    const afterTitleSlot = mount.useHeaderSlot('after-title');
    const pluginChild = document.createElement('span');

    afterTitleSlot.append(pluginChild);
    pageHeader.setTheme('dark');

    expect(endSlot.dataset.theme).toBe('dark');
    expect(afterTitleSlot.dataset.theme).toBe('dark');

    mount.clear();

    expect(endSlot.isConnected).toBe(false);
    expect(afterTitleSlot.isConnected).toBe(false);
    expect(pluginChild.parentElement).toBe(afterTitleSlot);
  });

  it('gives each mount ownership and ignores calls from stale mounts', () => {
    const {afterTitle, pageHeader} = createHeader();
    const first = pageHeader.createMount('page-a');
    const firstSlot = first.useHeaderSlot('after-title');

    const second = pageHeader.createMount('page-b');
    const secondSlot = second.useHeaderSlot('after-title');

    first.setTitle('Stale title');
    first.setActions([{id: 'refresh', icon: 'refresh-cw', label: 'Refresh', onClick: (): void => {}}]);
    first.clear();

    expect(firstSlot.isConnected).toBe(false);
    expect(secondSlot.parentElement).toBe(afterTitle);
    expect(getPageTitleOverride()).toBeNull();

    second.setTitle('Current title');
    expect(getPageTitleOverride()).toEqual({pluginName: 'page-b', title: 'Current title'});

    second.setTitle('');
    expect(getPageTitleOverride()).toBeNull();
  });

  it('clears actions, both slots, and the title override on disposal', () => {
    const {end: endElement, afterTitle, pageHeader} = createHeader();
    const mount = pageHeader.createMount('page-a');

    mount.setActions([{id: 'refresh', icon: 'refresh-cw', label: 'Refresh', onClick: (): void => {}}]);

    const afterTitleSlot = mount.useHeaderSlot('after-title');

    mount.useHeaderSlot('end');

    mount.setTitle('Custom title');
    mount.clear();

    expect(afterTitle.querySelector('.mndw-page-frame__slot')).toBeNull();
    expect(endElement.querySelector('.mndw-page-frame__slot')).toBeNull();
    expect(endElement.querySelector('.mndw-page-frame__actions')).toBeNull();
    expect(getPageTitleOverride()).toBeNull();
    expect(afterTitleSlot.isConnected).toBe(false);
  });
});

describe('calculatePageHeaderMeasurement', () => {
  it('leaves more action width when the title has no after-title slot', () => {
    const withoutSlot = calculatePageHeaderMeasurement({
      headerWidth: 500,
      titleWidth: 100,
      headerGapPx: 10,
      actionGapPx: 2,
    });
    const withSlot = calculatePageHeaderMeasurement({
      headerWidth: 500,
      titleWidth: 100,
      afterTitleWidth: 100,
      headerGapPx: 10,
      actionGapPx: 2,
    });

    expect(withoutSlot).toEqual({availablePx: 390, gapPx: 2});
    expect(withSlot).toEqual({availablePx: 280, gapPx: 2});
  });

  it('caps the title and after-title lead at sixty percent of the header', () => {
    expect(calculatePageHeaderMeasurement({
      headerWidth: 500,
      titleWidth: 480,
      afterTitleWidth: 120,
      headerGapPx: 10,
      actionGapPx: 2,
    })).toEqual({availablePx: 190, gapPx: 2});
  });

  it('leaves actions unmeasured when the header has no width', () => {
    expect(calculatePageHeaderMeasurement({
      headerWidth: 0,
      titleWidth: 100,
      headerGapPx: 10,
      actionGapPx: 2,
    })).toBeNull();
  });
});
