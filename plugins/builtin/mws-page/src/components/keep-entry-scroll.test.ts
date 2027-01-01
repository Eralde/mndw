import {afterEach, describe, expect, it} from 'vitest';
import {holdEntryPosition, watchTouch} from './keep-entry-scroll';

const CARD = 64;

describe('holdEntryPosition', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  /**
   * Two lists in a scroller, cards of 64 px one under the other from the top of the first list. `layout` says where
   * every card is on the screen now, as a browser would: by its place in the page and how far the page is scrolled.
   */
  function page(scrollTop: number): {host: HTMLElement; scroller: HTMLElement; layout: () => void} {
    const scroller = document.createElement('div');
    const host = document.createElement('div');
    const tops = new Map<Element, number>();
    let scrolled = scrollTop;

    scroller.style.overflowY = 'auto';

    Object.defineProperties(
      scroller,
      {
        scrollHeight: {value: 5000},
        clientHeight: {value: 600},
        scrollTop: {get: () => scrolled, set: (value: number) => void (scrolled = value)},
      },
    );

    scroller.getBoundingClientRect = (): DOMRect => ({top: 0} as DOMRect);

    for (const [group, count] of [['online', 20], ['offline', 3]] as const) {
      const list = document.createElement('ul');

      list.className = 'entries';

      host.append(list);

      for (let index = 1; index <= count; index += 1) {
        const card = document.createElement('button');

        card.className = 'entry';
        card.dataset.entryId = `${group}-${index}`;
        card.getBoundingClientRect = (): DOMRect => {
          const top = tops.get(card) ?? 0;

          return {top, bottom: top + CARD} as DOMRect;
        };

        list.append(card);
      }
    }

    scroller.append(host);
    document.body.append(scroller);

    const layout = (): void => {
      [...host.querySelectorAll('.entry')].forEach((card, index) => tops.set(card, index * CARD - scrollTop));
    };

    layout();

    return {host, scroller, layout};
  }

  const card = (host: HTMLElement, id: string): HTMLElement => {
    return host.querySelector<HTMLElement>(`[data-entry-id="${id}"]`) as HTMLElement;
  };

  it.each([[1], [5]])('scrolls by the height of the cards above the screen that left the list (%i of them)', (gone) => {
    const {host, scroller, layout} = page(640);
    const restore = holdEntryPosition(host);

    for (let index = 1; index <= gone; index += 1) {
      card(host, `online-${index}`).remove();
    }

    layout();
    restore();

    expect(scroller.scrollTop).toBe(640 - gone * CARD);
  });

  it('scrolls back by the height of the cards that returned above the screen', () => {
    const {host, scroller, layout} = page(640);
    const restore = holdEntryPosition(host);
    const returned = card(host, 'online-1').cloneNode() as HTMLElement;

    returned.dataset.entryId = 'online-0';

    host.querySelector('ul')?.prepend(returned);
    layout();
    restore();

    expect(scroller.scrollTop).toBe(640 + CARD);
  });

  it('is not dragged after the first card on the screen when that one moves to another place in its list', () => {
    const {host, scroller, layout} = page(640);
    const restore = holdEntryPosition(host);
    const roaming = card(host, 'online-11');

    // The client that was on the top of the screen is now far down the same list, below the screen.
    host.querySelector('ul')?.append(roaming);
    layout();
    restore();

    // The cards around it moved up by one card, which is what the page follows.
    expect(scroller.scrollTop).toBe(640 - CARD);
  });

  it('does nothing when no shift is shared by more than half of the cards on the screen', () => {
    const {host, scroller, layout} = page(640);
    const restore = holdEntryPosition(host);
    const [first, second] = [card(host, 'online-11'), card(host, 'online-12')];

    // Two cards on the screen swap their places: one moves down, one up, the others stay.
    second.after(first);
    layout();
    restore();

    expect(scroller.scrollTop).toBe(640);
  });

  it('does nothing when a card in the middle of the screen leaves and the shifts split in two', () => {
    const {host, scroller, layout} = page(640);
    const restore = holdEntryPosition(host);

    card(host, 'online-13').remove();
    layout();
    restore();

    expect(scroller.scrollTop).toBe(640);
  });

  it('holds by the cards that stayed when the first ones on the screen went to the other list', () => {
    const {host, scroller, layout} = page(640);
    const restore = holdEntryPosition(host);

    card(host, 'online-11').remove();
    card(host, 'online-12').remove();
    layout();
    restore();

    expect(scroller.scrollTop).toBe(640 - 2 * CARD);
  });

  it('leaves the top of the page alone', () => {
    const {host, scroller, layout} = page(0);
    const restore = holdEntryPosition(host);

    card(host, 'online-1').remove();
    layout();
    restore();

    expect(scroller.scrollTop).toBe(0);
  });
});

describe('watchTouch', () => {
  it('knows that a finger is on the list from the first touch to the last', () => {
    const host = document.createElement('div');
    const touch = watchTouch(host);
    const fire = (type: string, touches: number): void => {
      const event = new Event(type);

      Object.defineProperty(event, 'touches', {value: new Array(touches)});
      host.dispatchEvent(event);
    };

    expect(touch.down()).toBe(false);

    fire('touchstart', 1);
    expect(touch.down()).toBe(true);

    fire('touchend', 1);
    expect(touch.down()).toBe(true);

    fire('touchend', 0);
    expect(touch.down()).toBe(false);

    fire('touchstart', 1);
    fire('touchcancel', 0);
    expect(touch.down()).toBe(false);

    touch.stop();
    fire('touchstart', 1);
    expect(touch.down()).toBe(false);
  });
});
