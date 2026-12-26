import type {AttachedScrollbar, ScrollbarOptions, ScrollbarOverscroll} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import ScrollbarHost from './fixtures/ScrollbarHost.svelte';

// Every core call the attachment makes, in order, so a test can tell an option update from a re-attach.
const log = vi.hoisted((): string[] => []);

vi.mock('@mndw/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mndw/ui')>();
  const attachScrollbar = (element: HTMLElement, options?: ScrollbarOptions): AttachedScrollbar => {
    const attached = actual.attachScrollbar(element, options);
    const detach = (): void => {
      log.push('detach');
      attached();
    };

    log.push(`attach ${options?.overscroll ?? 'auto'}`);

    return Object.assign(
      detach,
      {
        detach,
        setOverscroll: (overscroll: ScrollbarOverscroll): void => {
          log.push(`set ${overscroll}`);
          attached.setOverscroll(overscroll);
        },
        refresh: attached.refresh,
      },
    );
  };

  return {...actual, attachScrollbar};
});

interface ScrollbarHostExports {
  setOverscroll(value: ScrollbarOverscroll): void;
  setShown(value: boolean): void;
  setLabel(value: string): void;
}

let mounted: ScrollbarHostExports | undefined;
let target: HTMLDivElement;

const scroller = (): HTMLElement | null => target.querySelector('.scroller');
const layer = (element: HTMLElement | null): HTMLElement | null | undefined =>
  element?.shadowRoot?.querySelector('.layer');

const render = (overscroll?: ScrollbarOverscroll): ScrollbarHostExports => {
  mounted = mount(ScrollbarHost, {target, props: {overscroll}}) as unknown as ScrollbarHostExports;

  flushSync();

  return mounted;
};

beforeEach(() => {
  log.length = 0;
  target = document.createElement('div');

  document.body.append(target);
});

afterEach(async () => {
  if (mounted !== undefined) {
    await unmount(mounted);

    mounted = undefined;
  }

  document.body.innerHTML = '';
});

describe('scrollbar attachment', () => {
  it('attaches the bar on mount with the given overscroll', () => {
    render('contain');

    const element = scroller();

    expect(log).toEqual(['attach contain']);
    expect(layer(element)?.hidden).toBe(false);
    expect(element?.style.overscrollBehavior).toBe('contain');
  });

  it('re-attaches on the same shadow root when the options change', () => {
    const host = render('contain');
    const element = scroller();
    const root = element?.shadowRoot;

    host.setOverscroll('none');
    flushSync();

    expect(log).toEqual(['attach contain', 'detach', 'attach none']);
    expect(scroller()).toBe(element);
    expect(element?.shadowRoot).toBe(root);
    expect(root?.querySelectorAll('.layer')).toHaveLength(1);
    expect(layer(element)?.hidden).toBe(false);
    expect(element?.style.overscrollBehavior).toBe('none');
  });

  it('does not attach again when unrelated state changes', () => {
    const host = render();

    host.setLabel('second');
    flushSync();

    expect(scroller()?.textContent).toBe('second');
    expect(log).toEqual(['attach auto']);
  });

  it('detaches when the element is removed', () => {
    const host = render('contain');
    const element = scroller();

    host.setShown(false);
    flushSync();

    expect(log).toEqual(['attach contain', 'detach']);
    expect(layer(element)?.hidden).toBe(true);
    expect(element?.style.overscrollBehavior).toBe('');
  });
});
