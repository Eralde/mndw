import type {AttachedReorder, ReorderOptions} from '@mndw/ui';
import {moveReorderRow} from '@mndw/ui/testing';
import {type App, type Ref, createApp, defineComponent, h, nextTick, ref} from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import ReorderHost from './fixtures/ReorderHost.vue';

const log = vi.hoisted((): string[] => []);

vi.mock('@mndw/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mndw/ui')>();
  const attachReorder = (element: HTMLElement, options: ReorderOptions): AttachedReorder => {
    const attached = actual.attachReorder(element, options);
    const detach = (): void => {
      log.push('detach');
      attached.detach();
    };

    log.push('attach');

    return Object.assign(
      detach,
      {
        detach,
        update: (next: ReorderOptions): void => {
          log.push('update');
          attached.update(next);
        },
        cancel: (): void => attached.cancel(),
      },
    );
  };

  return {...actual, attachReorder};
});

interface Host {
  label: Ref<string>;
  options: Ref<ReorderOptions>;
  shown: Ref<boolean>;
}

let app: App | undefined;
let target: HTMLDivElement;

const list = (): HTMLUListElement | null => target.querySelector<HTMLUListElement>('.list');

const render = (options: ReorderOptions): Host => {
  const host: Host = {label: ref('first'), options: ref(options), shown: ref(true)};
  const component = defineComponent(() => () => {
    return h(
      ReorderHost,
      {
        label: host.label.value,
        options: host.options.value,
        shown: host.shown.value,
      },
    );
  });

  app = createApp(component);

  app.mount(target);

  return host;
};

beforeEach(() => {
  log.length = 0;
  target = document.createElement('div');

  document.body.append(target);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0);

    return 1;
  });
});

afterEach(() => {
  app?.unmount();

  app = undefined;

  vi.restoreAllMocks();

  document.body.innerHTML = '';
});

describe('v-mndw-reorder', () => {
  it('attaches on mount and updates options without re-attaching', async () => {
    const firstMove = vi.fn();
    const secondMove = vi.fn();
    const host = render({onMove: firstMove});

    host.options.value = {onMove: secondMove};

    await nextTick();

    expect(log).toEqual(['attach', 'update']);
    expect(list()?.hasAttribute('data-mndw-reorder-root')).toBe(true);

    const element = list();

    if (element === null) {
      throw new Error('expected reorder list');
    }

    await moveReorderRow(element, 'b', {parentId: null, index: 0});

    expect(firstMove).not.toHaveBeenCalled();
    expect(secondMove).toHaveBeenCalledWith(expect.objectContaining({id: 'b', via: 'pointer'}));
  });

  it('does not re-attach on unrelated updates', async () => {
    const host = render({onMove: vi.fn()});

    host.label.value = 'second';

    await nextTick();

    expect(list()?.textContent).toContain('second');
    expect(log).toEqual(['attach', 'update']);
  });

  it('detaches on unmount', async () => {
    const host = render({onMove: vi.fn()});

    host.shown.value = false;

    await nextTick();

    expect(log).toEqual(['attach', 'detach']);
  });
});
