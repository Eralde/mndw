// @vitest-environment happy-dom
/* eslint id-blacklist: 0, max-lines-per-function: 0 -- a test file's describe blocks and axis names */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {activateScrollbar, ensureScrollbarParts, isScrollbarActive} from './scrollbar-core.js';
import {ScrollbarScheduler} from './scrollbar-scheduler.js';

const base = vi.hoisted(() => ({value: {inline: 0, block: 0}}));

vi.mock('./sticky-base.js', () => ({stickyBase: () => base.value}));

// happy-dom computes only the longhands.
const BOTH = 'overflow-x: auto; overflow-y: auto;';

interface Layout {
  clientWidth?: number;
  clientHeight?: number;
  scrollWidth?: number;
  scrollHeight?: number;
  scrollTop?: number;
  scrollLeft?: number;
}

const setup = () => {
  const frames: (() => void)[] = [];
  const observed = new Set<Element>();
  const scheduler = new ScrollbarScheduler({
    requestFrame: (callback) => frames.push(callback),
    cancelFrame: () => undefined,
    createResizeObserver: () =>
      ({
        observe: (element: Element) => observed.add(element),
        unobserve: (element: Element) => observed.delete(element),
      }) as unknown as ResizeObserver,
  });

  return {scheduler, frames, observed};
};

/** Layout is not computed by happy-dom, so a test states the numbers a browser would report. */
const lay = (host: HTMLElement, layout: Layout): void => {
  const values = {clientWidth: 200, clientHeight: 100, scrollWidth: 200, scrollHeight: 400, scrollTop: 0,
    scrollLeft: 0};

  for (const [name, value] of Object.entries({...values, ...layout})) {
    Object.defineProperty(host, name, {configurable: true, writable: true, value});
  }
};

const rect = (width: number, height: number): DOMRect => ({width, height, toJSON: () => ({})}) as DOMRect;

interface Mounted {
  host: HTMLElement;
  scheduler: ScrollbarScheduler;
  frames: (() => void)[];
  observed: Set<Element>;
  part: (selector: string) => HTMLElement;
}

const mount = (style = 'overflow-y: auto;', layout: Layout = {}, overscroll?: 'contain' | 'none'): Mounted => {
  const {scheduler, frames, observed} = setup();
  const host = document.createElement('div');

  host.style.cssText = style;

  document.body.append(host);
  lay(host, layout);

  const handle = activateScrollbar(host, {overscroll}, scheduler);
  const part = (selector: string): HTMLElement => {
    const found = host.shadowRoot?.querySelector<HTMLElement>(selector);

    if (!found) {
      throw new Error(`missing ${selector}`);
    }

    return found;
  };

  if (!handle) {
    throw new Error('the host refused the scrollbar');
  }

  // 10 px bars and a 24 px minimum thumb, as the probe element would report.
  part('.probe').getBoundingClientRect = () => rect(10, 24);

  scheduler.flush();
  // The frame the activation asked for is still pending; run it so the next mark asks for a fresh one.
  frames.splice(0).forEach((frame) => frame());

  return {host, scheduler, frames, observed, part};
};

beforeEach(() => {
  base.value = {inline: 0, block: 0};
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('drawing', () => {
  it('shows the vertical bar and sizes and places the thumb from the scroll position', () => {
    const {host, scheduler, part} = mount();

    expect(part('.bar-y').hidden).toBe(false);
    expect(part('.bar-x').hidden).toBe(true);
    expect(part('.bar-y .thumb').style.blockSize).toBe('25px');
    expect(part('.bar-y .thumb').style.transform).toBe('translateY(0px)');

    lay(host, {scrollTop: 150});
    host.dispatchEvent(new Event('scroll'));
    scheduler.flush();

    expect(part('.bar-y .thumb').style.transform).toBe('translateY(37.5px)');
  });

  it('draws only the axes the computed overflow asks for', () => {
    const both = mount(BOTH, {scrollWidth: 800});
    const hidden = mount('overflow-x: hidden; overflow-y: hidden;', {scrollWidth: 800});
    const sideways = mount('overflow-x: auto; overflow-y: hidden;', {scrollWidth: 800});

    expect([both.part('.bar-y').hidden, both.part('.bar-x').hidden, both.part('.corner').hidden]).toEqual([
      false,
      false,
      false,
    ]);
    expect([hidden.part('.bar-y').hidden, hidden.part('.bar-x').hidden]).toEqual([true, true]);
    expect([sideways.part('.bar-y').hidden, sideways.part('.bar-x').hidden]).toEqual([true, false]);
  });

  it('leaves room for the other bar at the corner', () => {
    const {part} = mount(BOTH, {scrollWidth: 800});

    // Track = client minus the 10 px bar of the other axis: 90 px for a 100/400 share is 22.5, below the 24 minimum.
    expect(part('.bar-y .thumb').style.blockSize).toBe('24px');
    expect(part('.bar-x .thumb').style.inlineSize).toBe('47.5px');
  });

  it('hides the bar again when the content stops overflowing', () => {
    const {host, scheduler, part} = mount();

    lay(host, {scrollHeight: 100});
    host.dispatchEvent(new Event('scroll'));
    scheduler.flush();

    expect(part('.bar-y').hidden).toBe(true);
  });

  it('mirrors the horizontal thumb in an RTL host', () => {
    const {part} = mount(`${BOTH} direction: rtl;`, {scrollWidth: 800, scrollLeft: -300});

    expect(part('.bar-x .thumb').style.transform).toBe('translateX(-71.25px)');
  });

  it('writes a value only when it changed', () => {
    const {host, scheduler, part} = mount();
    const layer = part('.layer');
    const setProperty = vi.spyOn(layer.style, 'setProperty');
    const thumb = part('.bar-y .thumb');
    const transform = vi.fn();

    Object.defineProperty(thumb.style, 'transform', {configurable: true, get: () => 'translateY(0px)', set: transform});
    host.dispatchEvent(new Event('scroll'));
    scheduler.flush();

    expect(setProperty).not.toHaveBeenCalled();
    expect(transform).not.toHaveBeenCalled();

    lay(host, {scrollTop: 100});
    host.dispatchEvent(new Event('scroll'));
    scheduler.flush();

    expect(transform).toHaveBeenCalledTimes(1);
    expect(setProperty).not.toHaveBeenCalled();
  });
});

describe('padding', () => {
  it('translates the layer from the content corner to the scrollport corner', () => {
    base.value = {inline: 1, block: 1};

    const {part} = mount('overflow-y: auto; padding: 16px;');
    const {style} = part('.layer');

    expect(style.getPropertyValue('--_mndw-sb-ty')).toBe('-16px');
    expect(style.getPropertyValue('--_mndw-sb-tx')).toBe('-16px');
  });

  it('needs no sticky inset where the engine pins from the content box', () => {
    base.value = {inline: 1, block: 1};

    const {style} = mount('overflow-y: auto; padding: 16px;').part('.layer');

    expect([style.getPropertyValue('--_mndw-sb-pt'), style.getPropertyValue('--_mndw-sb-pi')]).toEqual(['0px', '0px']);
  });

  it('adds the padding as the sticky inset where the engine pins from the scrollport', () => {
    const {style} = mount('overflow-y: auto; padding: 16px;').part('.layer');

    expect([style.getPropertyValue('--_mndw-sb-pt'), style.getPropertyValue('--_mndw-sb-pi')]).toEqual([
      '16px',
      '16px',
    ]);
  });

  it('flips the horizontal translate for an RTL host', () => {
    base.value = {inline: 1, block: 1};

    const {part} = mount('overflow-y: auto; padding: 16px; direction: rtl;');

    expect(part('.layer').style.getPropertyValue('--_mndw-sb-tx')).toBe('16px');
  });

  it('gives the layer the host size for the bars to position against', () => {
    const {style} = mount('overflow-y: auto;', {clientWidth: 240, clientHeight: 160}).part('.layer');

    expect([style.getPropertyValue('--_mndw-sb-w'), style.getPropertyValue('--_mndw-sb-h')]).toEqual([
      '240px',
      '160px',
    ]);
  });
});

describe('overscroll', () => {
  it('sets overscroll-behavior on the host and restores the host\'s own value on detach', () => {
    const {scheduler} = setup();
    const host = document.createElement('div');

    host.style.overscrollBehavior = 'none';

    const handle = activateScrollbar(host, {overscroll: 'contain'}, scheduler);

    expect(host.style.overscrollBehavior).toBe('contain');

    handle?.detach();

    expect(host.style.overscrollBehavior).toBe('none');
  });

  it('leaves the property alone for auto, and removes only what it set', () => {
    const {scheduler} = setup();
    const host = document.createElement('div');
    const handle = activateScrollbar(host, {}, scheduler);

    expect(host.style.overscrollBehavior).toBe('');

    handle?.setOverscroll('none');
    expect(host.style.overscrollBehavior).toBe('none');
    handle?.setOverscroll('auto');
    expect(host.style.overscrollBehavior).toBe('');
  });
});

describe('attaching', () => {
  it('refuses an element that already owns a foreign shadow root', () => {
    const host = document.createElement('div');

    host.attachShadow({mode: 'closed'});

    expect(activateScrollbar(host, {}, setup().scheduler)).toBeNull();
    expect(isScrollbarActive(host)).toBe(false);
  });

  it('keeps one shadow root across detach and re-attach', () => {
    const {scheduler} = setup();
    const host = document.createElement('div');
    const first = activateScrollbar(host, {}, scheduler);
    const root = host.shadowRoot;

    first?.detach();

    expect(isScrollbarActive(host)).toBe(false);
    expect(host.shadowRoot?.querySelector<HTMLElement>('.layer')?.hidden).toBe(true);

    activateScrollbar(host, {}, scheduler);

    expect(host.shadowRoot).toBe(root);
    expect(host.shadowRoot?.querySelectorAll('.layer')).toHaveLength(1);
    expect(host.shadowRoot?.querySelector<HTMLElement>('.layer')?.hidden).toBe(false);
  });

  it('activating an active element twice keeps one instance', () => {
    const {scheduler} = setup();
    const host = document.createElement('div');

    activateScrollbar(host, {}, scheduler)?.detach();
    activateScrollbar(host, {}, scheduler);
    activateScrollbar(host, {overscroll: 'contain'}, scheduler);

    expect(host.style.overscrollBehavior).toBe('contain');
  });

  it('stops listening once detached', () => {
    const {host, scheduler, frames} = mount();
    const handle = activateScrollbar(host, {}, scheduler);

    handle?.detach();
    host.dispatchEvent(new Event('scroll'));

    expect(frames).toHaveLength(0);
  });

  it('makes a stale handle inert, even after the element is attached again', () => {
    const {host, scheduler, frames} = mount();
    const stale = activateScrollbar(host, {}, scheduler);

    stale?.detach();
    stale?.setOverscroll('none');
    stale?.refresh();

    expect(host.style.overscrollBehavior).toBe('');
    expect(frames).toHaveLength(0);

    activateScrollbar(host, {overscroll: 'contain'}, scheduler);
    stale?.setOverscroll('none');
    stale?.detach();

    expect(host.style.overscrollBehavior).toBe('contain');
    expect(isScrollbarActive(host)).toBe(true);
  });

  it('takes the host-only sheet off a live element on detach', () => {
    const {host, scheduler} = mount();
    const adopted = (): string =>
      [...(host.shadowRoot?.adoptedStyleSheets ?? [])]
        .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
        .join('\n');

    expect(adopted()).toContain('scrollbar-width: none');
    expect(adopted()).toContain('--mndw-scrollbar-gutter');

    activateScrollbar(host, {}, scheduler)?.detach();

    expect(adopted()).not.toContain('scrollbar-width: none');
    expect(adopted()).not.toContain('--mndw-scrollbar-gutter');
  });

  it('builds the shared parts once and adopts the sheets', () => {
    const host = document.createElement('div');
    const parts = ensureScrollbarParts(host);

    expect(ensureScrollbarParts(host)).toBe(parts);
    expect(parts?.root.querySelectorAll('[part="scrollbar"]')).toHaveLength(2);
    expect(parts?.root.querySelector('.layer')?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('re-checks', () => {
  it.each(['scroll', 'pointerenter', 'focusin'])('marks the instance on %s', (type) => {
    const {host, frames} = mount();

    host.dispatchEvent(new Event(type));

    expect(frames).toHaveLength(1);
  });

  it('observes the new child when slotchange reports one', () => {
    const {host, part, frames, observed} = mount();
    const child = document.createElement('div');

    host.append(child);
    part('slot').dispatchEvent(new Event('slotchange'));

    expect(frames).toHaveLength(1);
    expect(observed.has(child)).toBe(true);
  });
});

describe('pointer input', () => {
  const press = (target: HTMLElement, type: string, init: PointerEventInit): void => {
    target.dispatchEvent(new PointerEvent(type, {bubbles: true, pointerId: 1, pointerType: 'mouse', ...init}));
  };

  const withCapture = (thumb: HTMLElement): void => {
    Object.assign(thumb, {setPointerCapture: vi.fn(), releasePointerCapture: vi.fn()});
  };

  it('maps a thumb drag to the native scrollTop and clamps at the end', () => {
    const {host, part} = mount();
    const thumb = part('.bar-y .thumb');

    withCapture(thumb);
    press(thumb, 'pointerdown', {clientY: 5});
    press(thumb, 'pointermove', {clientY: 80});

    expect(host.scrollTop).toBe(300);
    expect(part('.layer').dataset.dragging).toBe('y');

    press(thumb, 'pointermove', {clientY: 900});
    expect(host.scrollTop).toBe(300);

    press(thumb, 'pointerup', {clientY: 900});
    expect(part('.layer').dataset.dragging).toBeUndefined();
  });

  it('clears the dragging attribute when the bar is detached mid-drag', () => {
    const {host, part, scheduler} = mount();
    const thumb = part('.bar-y .thumb');

    withCapture(thumb);
    press(thumb, 'pointerdown', {clientY: 5});
    expect(part('.layer').dataset.dragging).toBe('y');

    activateScrollbar(host, {}, scheduler)?.detach();

    expect(part('.layer').dataset.dragging).toBeUndefined();
  });

  it('drags with touch and pen too', () => {
    const {host, part} = mount();
    const thumb = part('.bar-y .thumb');

    withCapture(thumb);
    press(thumb, 'pointerdown', {clientY: 5, pointerType: 'touch'});
    press(thumb, 'pointermove', {clientY: 30, pointerType: 'touch'});

    expect(host.scrollTop).toBe(100);
  });

  it('moves the horizontal thumb against the pointer in an RTL host', () => {
    const {host, part} = mount(`${BOTH} direction: rtl;`, {scrollWidth: 800});
    const thumb = part('.bar-x .thumb');

    withCapture(thumb);
    press(thumb, 'pointerdown', {clientX: 100});
    press(thumb, 'pointermove', {clientX: 52});

    // The 47.5 px thumb travels 142.5 px for 600 px of scroll, and dragging 48 px left scrolls toward the RTL end.
    expect(host.scrollLeft).toBeCloseTo(-202.1, 1);
  });

  it('centers the thumb on a mouse press on the track and ignores touch presses there', () => {
    const {host, part} = mount();
    const track = part('.bar-y .track');

    track.getBoundingClientRect = () => ({top: 0, left: 0, right: 10, bottom: 100, width: 10, height: 100}) as DOMRect;

    press(track, 'pointerdown', {clientY: 75, pointerType: 'touch'});

    expect(host.scrollTop).toBe(0);

    press(track, 'pointerdown', {clientY: 75});

    expect(host.scrollTop).toBe(250);
  });

  it('centers the horizontal thumb on a mouse press on its track', () => {
    const {host, part} = mount(BOTH, {scrollWidth: 800});
    const track = part('.bar-x .track');

    track.getBoundingClientRect = () =>
      ({top: 90, left: 0, right: 190, bottom: 100, width: 190, height: 10}) as DOMRect;

    press(track, 'pointerdown', {clientX: 100});

    expect(host.scrollLeft).toBeCloseTo(321.05, 1);
  });

  it('measures a horizontal track press from the right edge in an RTL host', () => {
    const {host, part} = mount(`${BOTH} direction: rtl;`, {scrollWidth: 800});
    const track = part('.bar-x .track');

    track.getBoundingClientRect = () =>
      ({top: 90, left: 0, right: 190, bottom: 100, width: 190, height: 10}) as DOMRect;

    press(track, 'pointerdown', {clientX: 90});

    expect(host.scrollLeft).toBeCloseTo(-321.05, 1);
  });
});
