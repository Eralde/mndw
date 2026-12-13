// @vitest-environment happy-dom
/* eslint id-blacklist: 0, max-lines-per-function: 0 -- a test file's describe blocks and axis names */
import {afterEach, describe, expect, it} from 'vitest';
import {defineComponents} from '../testing/index.js';
import {MNDW_SCROLL_AREA_TAG, MndwScrollArea} from './scroll-area.js';
import {isScrollbarActive} from './scrollbar-core.js';
import {scrollbarCoreStyles, scrollbarHostStyles} from './scrollbar-styles.js';

defineComponents([MNDW_SCROLL_AREA_TAG, MndwScrollArea]);

afterEach(() => {
  document.body.innerHTML = '';
});

const mount = (attributes: Record<string, string> = {}): MndwScrollArea => {
  const area = document.createElement(MNDW_SCROLL_AREA_TAG);

  for (const [name, value] of Object.entries(attributes)) {
    area.setAttribute(name, value);
  }

  area.append(document.createElement('div'));
  document.body.append(area);

  return area;
};

describe('<mndw-scroll-area>', () => {
  it('keeps the parts and the thumb class its consumers style', () => {
    const root = mount().shadowRoot;

    expect(root?.querySelectorAll('[part="scrollbar"]')).toHaveLength(2);
    expect(root?.querySelectorAll('[part="track"]')).toHaveLength(2);
    expect(root?.querySelectorAll('[part="thumb"].thumb')).toHaveLength(2);
    expect(root?.querySelector('slot')).not.toBeNull();
    expect(root?.querySelector('[part="viewport"]')).toBeNull();
  });

  it('is its own viewport, so scrolling, scroll events and scrollTop stay native', () => {
    const area = mount();

    expect(area.viewportElement).toBe(area);
  });

  it('draws while connected and stops when removed', () => {
    const area = mount();

    expect(isScrollbarActive(area)).toBe(true);

    area.remove();

    expect(isScrollbarActive(area)).toBe(false);

    document.body.append(area);

    expect(isScrollbarActive(area)).toBe(true);
  });

  it('forces display: block, clips sideways unless axis is both, and leaves overflow to the page', () => {
    const styles = String(MndwScrollArea.styles);

    expect(styles).toMatch(/:host\s*\{[^}]*display:\s*block\s*!important/u);
    expect(styles).toMatch(/:host\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto/u);
    expect(styles).toMatch(/:host\(\[axis='both'\]\)\s*\{\s*overflow:\s*auto;?\s*\}/u);
    expect(styles).not.toMatch(/overflow[^;]*!important/u);
  });

  // Both entries adopt the host sheet while the bar is drawn. A scroller that is not positioned lets an absolute
  // child take its containing block from an ancestor outside the scroller; a hidden live region then sits at its
  // static position, stays unclipped, and grows that ancestor's box (a dashboard tile, for example).
  it('is a containing block for absolutely positioned content', () => {
    expect(String(scrollbarHostStyles)).toMatch(/:host\s*\{[^}]*position:\s*relative;/u);
  });

  it('can be hidden with the hidden attribute, which no page CSS can override', () => {
    const styles = String(MndwScrollArea.styles);

    expect(styles).toMatch(/:host\(\[hidden\]\)\s*\{\s*display:\s*none\s*!important;?\s*\}/u);
  });

  it.each([
    [{}, ''],
    [{overscroll: 'contain'}, 'contain'],
    [{overscroll: 'none'}, 'none'],
    [{overscroll: 'bogus'}, ''],
  ])('applies overscroll %j to the host as %j', (attributes, expected) => {
    expect(mount(attributes).style.overscrollBehavior).toBe(expected);
  });

  it('follows overscroll attribute changes and restores the page value when it goes back to auto', () => {
    const area = mount({overscroll: 'contain'});

    area.setAttribute('overscroll', 'none');
    expect(area.style.overscrollBehavior).toBe('none');

    area.setAttribute('overscroll', 'auto');
    expect(area.style.overscrollBehavior).toBe('');
    expect(area.overscroll).toBe('auto');
  });

  it('reflects the overscroll property to the attribute', () => {
    const area = mount();

    area.overscroll = 'contain';

    expect(area.getAttribute('overscroll')).toBe('contain');
    expect(area.style.overscrollBehavior).toBe('contain');
  });

  it('keeps refresh() callable before it is connected', () => {
    const area = document.createElement(MNDW_SCROLL_AREA_TAG);

    expect(() => area.refresh()).not.toThrow();
  });

  it('uses emitted theme tokens without fallbacks, and does not redeclare them on the host', () => {
    const styles = String(MndwScrollArea.styles);

    for (const token of ['size', 'track', 'thumb', 'thumb-hover', 'radius']) {
      expect(styles).toContain(`var(--mndw-scrollbar-${token})`);
    }

    expect(styles).not.toMatch(/var\(--mndw-scrollbar-(?:size|radius|track|thumb|thumb-hover|thumb-min-size),/u);
    expect(styles).not.toMatch(/--mndw-scrollbar-(?:size|radius|track|thumb|thumb-hover|thumb-min-size)\s*:/u);
  });

  it('declares the gutter variable on the removable host sheet and drops it for the native bar', () => {
    const host = String(scrollbarHostStyles).replace(/\s+/gu, ' ');
    const core = String(scrollbarCoreStyles).replace(/\s+/gu, ' ');

    expect(host).toContain(
      ':host { position: relative; scrollbar-width: none; --mndw-scrollbar-gutter: var(--mndw-scrollbar-size); }',
    );
    expect(host).toMatch(
      /@media \(hover: none\) and \(pointer: coarse\), \(forced-colors: active\) \{ :host \{ scrollbar-width: auto; --mndw-scrollbar-gutter: 0rem; \} \}/u,
    );
    expect(core).toContain(
      '@media (hover: none) and (pointer: coarse), (forced-colors: active) { .layer { display: none; } }',
    );
    expect(core).toMatch(/@media print \{ \.layer \{ display: none; \} \}/u);
    expect(String(MndwScrollArea.styles)).not.toContain('scrollbar-width: none');
  });
});
