import type {AttachedReorder, ReorderOptions} from '@mndw/ui';
import {layoutReorderList, moveReorderRow, reorderPointerEvent} from '@mndw/ui/testing';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import ReorderHost from './fixtures/ReorderHost.svelte';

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

interface ReorderHostExports {
  setAnnounce(value: ReorderOptions['announce']): void;
  setScroller(value: HTMLElement | undefined): void;
  setShown(value: boolean): void;
}

let mounted: ReorderHostExports | undefined;
let target: HTMLDivElement;

const list = (): HTMLUListElement | null => target.querySelector<HTMLUListElement>('.list');

const render = (onMove: ReorderOptions['onMove']): ReorderHostExports => {
  mounted = mount(ReorderHost, {target, props: {onMove}}) as unknown as ReorderHostExports;

  flushSync();

  return mounted;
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

afterEach(async () => {
  if (mounted !== undefined) {
    await unmount(mounted);

    mounted = undefined;
  }

  vi.restoreAllMocks();

  document.body.innerHTML = '';
});

describe('reorder attachment', () => {
  it('does not re-attach when state read by the announce getter changes', () => {
    const host = render(vi.fn());

    host.setAnnounce(vi.fn());
    flushSync();

    expect(log).toEqual(['attach']);
  });

  it('keeps an active move when state read through an option getter changes', () => {
    const onMove = vi.fn();
    const host = render(onMove);
    const element = list();

    if (element === null) {
      throw new Error('expected reorder list');
    }

    layoutReorderList(element);
    element.querySelector('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]')?.dispatchEvent(
      reorderPointerEvent('pointerdown', {clientY: 48}),
    );
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientY: 30}));
    host.setScroller(element);
    flushSync();
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientY: 0}));

    expect(onMove).toHaveBeenCalledOnce();
    expect(log).toEqual(['attach']);
  });

  it('moves a row through onMove', async () => {
    const onMove = vi.fn();

    render(onMove);

    const element = list();

    if (element === null) {
      throw new Error('expected reorder list');
    }

    await moveReorderRow(element, 'b', {parentId: null, index: 0});

    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({id: 'b', via: 'pointer'}));
    expect(log).toEqual(['attach']);
  });

  it('detaches when its list is removed', () => {
    const host = render(vi.fn());

    host.setShown(false);
    flushSync();

    expect(log).toEqual(['attach', 'detach']);
  });
});
