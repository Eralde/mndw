import type {AttachedScrollbar, ScrollbarOptions, ScrollbarOverscroll} from '@mndw/ui';
import {type App, type Ref, createApp, defineComponent, h, nextTick, reactive, ref, withDirectives} from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {vMndwScrollbar} from './scrollbar-directive.js';

// Every core call the directive makes, in order, so a test can tell an option update from a re-attach.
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

interface Host {
  overscroll: Ref<ScrollbarOverscroll | undefined>;
  shown: Ref<boolean>;
  label: Ref<string>;
}

let app: App | undefined;
let target: HTMLDivElement;

const scroller = (): HTMLElement | null => target.querySelector('.scroller');
const layer = (element: HTMLElement | null): HTMLElement | null | undefined =>
  element?.shadowRoot?.querySelector('.layer');

const render = (overscroll?: ScrollbarOverscroll): Host => {
  const host: Host = {overscroll: ref(overscroll), shown: ref(true), label: ref('first')};
  const component = defineComponent(() => () => {
    if (!host.shown.value) {
      return null;
    }

    // A fresh options object on every render, as a template literal would give.
    const value = host.overscroll.value === undefined ? undefined : {overscroll: host.overscroll.value};

    return withDirectives(h('div', {class: 'scroller'}, host.label.value), [[vMndwScrollbar, value]]);
  });

  app = createApp(component);

  app.mount(target);

  return host;
};

beforeEach(() => {
  log.length = 0;
  target = document.createElement('div');

  document.body.append(target);
});

afterEach(() => {
  app?.unmount();

  app = undefined;
  document.body.innerHTML = '';
});

describe('v-mndw-scrollbar', () => {
  it('attaches the bar on mount with the given overscroll', () => {
    render('contain');

    const element = scroller();

    expect(log).toEqual(['attach contain']);
    expect(layer(element)?.hidden).toBe(false);
    expect(element?.style.overscrollBehavior).toBe('contain');
  });

  it('attaches with no value', () => {
    render();

    expect(log).toEqual(['attach auto']);
    expect(layer(scroller())?.hidden).toBe(false);
  });

  it('applies an overscroll change on update without re-attaching', async () => {
    const host = render('contain');
    const element = scroller();

    host.overscroll.value = 'none';

    await nextTick();

    expect(element?.style.overscrollBehavior).toBe('none');

    host.overscroll.value = undefined;

    await nextTick();

    expect(log).toEqual(['attach contain', 'set none', 'set auto']);
    expect(element?.style.overscrollBehavior).toBe('');
    expect(layer(element)?.hidden).toBe(false);
  });

  it('does not attach again or touch overscroll on an unrelated update', async () => {
    const host = render('contain');

    host.label.value = 'second';

    await nextTick();

    expect(scroller()?.textContent).toBe('second');
    expect(log).toEqual(['attach contain']);
  });

  it('detaches on unmount', async () => {
    const host = render('contain');
    const element = scroller();

    host.shown.value = false;

    await nextTick();

    expect(log).toEqual(['attach contain', 'detach']);
    expect(layer(element)?.hidden).toBe(true);
    expect(element?.style.overscrollBehavior).toBe('');
  });
});

describe('v-mndw-scrollbar with a reactive options object', () => {
  it('applies an overscroll changed in place on a reactive options object at the next render', async () => {
    const options = reactive<ScrollbarOptions>({overscroll: 'contain'});
    const label = ref('first');

    // The same options object on every render: `oldValue` is that object too, so only the last applied value tells.
    app = createApp(
      defineComponent(() => () =>
        withDirectives(h('div', {class: 'scroller'}, label.value), [[vMndwScrollbar, options]])
      ),
    );

    app.mount(target);

    const element = scroller();

    options.overscroll = 'none';
    label.value = 'second';

    await nextTick();

    expect(scroller()?.textContent).toBe('second');
    expect(element?.style.overscrollBehavior).toBe('none');

    label.value = 'third';

    await nextTick();

    expect(log).toEqual(['attach contain', 'set none']);
  });
});
