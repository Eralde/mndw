/* eslint id-blacklist: 0 */
import {vi} from 'vitest';

const ROW_HEIGHT = 20;
const GAP = 4;
const INDENT = 24;
const WIDTH = 300;

const domRect = (top: number, bottom: number, left: number): DOMRect => {
  return {
    top,
    bottom,
    left,
    right: WIDTH,
    width: WIDTH - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
};

const place = (element: Element, top: number, bottom: number, left = 0): void => {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(domRect(top, bottom, left));
};

/**
 * happy-dom does no layout, so this gives the rows of the editor's list the place they would have: each row 20 high,
 * 4 apart, the rows of a group (or its "no items" note) indented by 24. The first row's top is `top`. Returns the
 * list's rows in order.
 */
export const layoutList = (list: HTMLElement, top = 0): Map<string, DOMRect> => {
  const rows = new Map<string, DOMRect>();
  let cursor = top;

  list.style.rowGap = `${GAP}px`;

  const placeRow = (item: Element, left: number): void => {
    place(item, cursor, cursor + ROW_HEIGHT, left);
    rows.set((item as HTMLElement).dataset.rowId ?? '', item.getBoundingClientRect());
    cursor += ROW_HEIGHT + GAP;
  };

  for (const item of list.children) {
    if (!item.classList.contains('menu-group')) {
      placeRow(item, 0);

      continue;
    }

    const blockTop = cursor;
    const header = item.querySelector('.menu-row--group');

    if (header !== null) {
      place(header, cursor, cursor + ROW_HEIGHT);
    }

    cursor += ROW_HEIGHT + GAP;

    const childList = item.querySelector(':scope > .menu-children');
    const note = item.querySelector(':scope > .menu-group__empty');

    if (childList !== null) {
      const childTop = cursor;

      [...childList.children].forEach((child) => placeRow(child, INDENT));
      place(childList, childTop, cursor - GAP, INDENT);
    } else if (note !== null) {
      place(note, cursor, cursor + ROW_HEIGHT, INDENT);
      cursor += ROW_HEIGHT + GAP;
    }

    place(item, blockTop, cursor - GAP);
    rows.set((item as HTMLElement).dataset.rowId ?? '', item.getBoundingClientRect());
  }

  return rows;
};

/** A pointer event as a browser sends it for one pointer; happy-dom takes the fields as the constructor options. */
export const pointerEvent = (type: string, init: PointerEventInit = {}): PointerEvent => {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    pointerType: 'mouse',
    button: 0,
    // The button is down from the press until the release.
    buttons: type === 'pointerdown' || type === 'pointermove' ? 1 : 0,
    ...init,
  });
};
