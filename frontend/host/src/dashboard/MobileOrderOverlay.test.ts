// @vitest-environment happy-dom
/* eslint id-blacklist: 0 */
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {defineMndwUi} from '@mndw/ui';
import {layoutReorderList, reorderPointerEvent} from '@mndw/ui/testing';
import {flushSync, mount, unmount} from 'svelte';
import MobileOrderOverlay from './MobileOrderOverlay.svelte';

type MndwButtonHost = HTMLElement & {disabled: boolean};

const CARDS = [
  {id: 'widget-clock:1', label: 'Clock'},
  {id: 'widget-traffic:1', label: 'TX/RX Traffic 1'},
  {id: 'widget-traffic:2', label: 'TX/RX Traffic 2'},
];

function mountOverlay(cards = CARDS) {
  const target = document.createElement('div');
  const onCommit = vi.fn<(order: string[]) => void>();
  const close = vi.fn();

  document.body.appendChild(target);

  const component = mount(
    MobileOrderOverlay,
    {
      target,
      props: {cards, onCommit, close},
    },
  );

  flushSync();

  return {component, target, onCommit, close};
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

const cardLabels = (target: HTMLElement): string[] =>
  [...target.querySelectorAll('.mndw-order-card__label')].map((el) => el.textContent ?? '');

beforeAll(() => {
  defineMndwUi();
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('MobileOrderOverlay', () => {
  it('renders one card per widget instance with distinguishable duplicate labels', () => {
    const {component, target} = mountOverlay();

    expect(cardLabels(target)).toEqual(['Clock', 'TX/RX Traffic 1', 'TX/RX Traffic 2']);

    void unmount(component);
  });

  it('move-down reorders the draft without committing until Save', () => {
    const {component, target, onCommit, close} = mountOverlay();

    target.querySelectorAll<HTMLElement>('[aria-label="Move Clock down"]')[0]?.click();
    flushSync();

    expect(cardLabels(target)).toEqual(['TX/RX Traffic 1', 'Clock', 'TX/RX Traffic 2']);
    expect(onCommit).not.toHaveBeenCalled();

    const saveButton = [...target.querySelectorAll('mndw-button')].find((button) =>
      button.textContent?.trim() === 'Save'
    );

    saveButton?.click();
    flushSync();

    expect(onCommit).toHaveBeenCalledWith(['widget-traffic:1', 'widget-clock:1', 'widget-traffic:2']);
    expect(close).toHaveBeenCalledWith(undefined);

    void unmount(component);
  });

  it('disables move-up on the first card and move-down on the last', () => {
    const {component, target} = mountOverlay();
    const ups = target.querySelectorAll<MndwButtonHost>('.mndw-order-card__moves mndw-button:first-child');
    const downs = target.querySelectorAll<MndwButtonHost>('.mndw-order-card__moves mndw-button:last-child');

    expect(ups[0]?.disabled).toBe(true);
    expect(downs[downs.length - 1]?.disabled).toBe(true);

    void unmount(component);
  });

  it('renders shared arrow icons on the move buttons', async () => {
    const {component, target} = mountOverlay();
    const ups = target.querySelectorAll<MndwButtonHost>('.mndw-order-card__moves mndw-button:first-child');
    const downs = target.querySelectorAll<MndwButtonHost>('.mndw-order-card__moves mndw-button:last-child');

    await Promise.resolve();

    expect(ups[0]?.querySelector('mndw-icon')?.getAttribute('name')).toBe('arrow-up');
    expect(downs[0]?.querySelector('mndw-icon')?.getAttribute('name')).toBe('arrow-down');

    void unmount(component);
  });
});

describe('MobileOrderOverlay handles', () => {
  it('names each handle after its card', () => {
    const {component, target} = mountOverlay();
    const handles = target.querySelectorAll('[data-mndw-reorder-handle]');

    expect([...handles].map((handle) => handle.getAttribute('aria-label'))).toEqual([
      'Reorder Clock',
      'Reorder TX/RX Traffic 1',
      'Reorder TX/RX Traffic 2',
    ]);

    void unmount(component);
  });

  it('dragging a handle reorders the draft only on release, and Save commits the new order', async () => {
    const {component, target, onCommit} = mountOverlay();
    const list = target.querySelector<HTMLElement>('.mndw-order-overlay__list') as HTMLElement;
    const handle = target.querySelector<HTMLElement>('[data-mndw-reorder-handle]') as HTMLElement;
    const pointer = (type: string, clientY: number): void => {
      handle.dispatchEvent(reorderPointerEvent(type, {clientX: 100, clientY}));
    };

    layoutReorderList(list);
    // The cards are 20 high, 4 apart: the second spans 24-44, so 40 is below its middle: the drop goes after it.
    pointer('pointerdown', 10);
    pointer('pointermove', 40);
    flushSync();

    expect(cardLabels(target)).toEqual(['Clock', 'TX/RX Traffic 1', 'TX/RX Traffic 2']);

    pointer('pointerup', 40);
    await settle();

    expect(cardLabels(target)).toEqual(['TX/RX Traffic 1', 'Clock', 'TX/RX Traffic 2']);
    expect(onCommit).not.toHaveBeenCalled();

    [...target.querySelectorAll('mndw-button')].find((button) => button.textContent?.trim() === 'Save')?.click();
    flushSync();

    expect(onCommit).toHaveBeenCalledWith(['widget-traffic:1', 'widget-clock:1', 'widget-traffic:2']);

    void unmount(component);
  });

  it('picks a card up on the handle with the keyboard, moves it with the arrows and drops it with Space', async () => {
    const {component, target} = mountOverlay();
    const list = target.querySelector<HTMLElement>('.mndw-order-overlay__list') as HTMLElement;
    const handle = target.querySelector<HTMLElement>('[data-mndw-reorder-handle]') as HTMLElement;
    const click = (): void => {
      handle.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 0}));
    };

    layoutReorderList(list);
    click();
    handle.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true}));
    click();
    await settle();

    expect(cardLabels(target)).toEqual(['TX/RX Traffic 1', 'Clock', 'TX/RX Traffic 2']);

    void unmount(component);
  });
});
