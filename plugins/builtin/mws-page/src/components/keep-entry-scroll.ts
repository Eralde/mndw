/** The nearest ancestor that scrolls, or the page itself. */
function scrollParent(element: HTMLElement): HTMLElement {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    const {overflowY} = getComputedStyle(parent);

    if ((overflowY === 'auto' || overflowY === 'scroll') && parent.scrollHeight > parent.clientHeight) {
      return parent;
    }
  }

  return (document.scrollingElement ?? document.documentElement) as HTMLElement;
}

/** The cards on the screen it may hold the position by, in case the first ones move away themselves. */
const MAX_ANCHORS = 6;

interface Anchor {
  id: string;
  group: number;
  top: number;
}

/**
 * The shift that more than half of the noted cards share, or null. A card that only changed its place inside its
 * list (a roaming client under "By node", a renamed one under "By name") would drag the page after it; the cards that
 * did not move out-vote it.
 */
function sharedShift(shifts: number[], noted: number): number | null {
  for (const candidate of shifts) {
    if (shifts.filter((shift) => Math.abs(shift - candidate) < 1).length * 2 > noted) {
      return candidate;
    }
  }

  return null;
}

/**
 * A card that moves to another list changes the height above the cards below it, and not every browser holds the
 * picture still for that (Safari does not). This notes where the first cards on the screen are, and the returned
 * function puts the page back by the shift that most of them show.
 */
export function holdEntryPosition(host: HTMLElement): () => void {
  const groups = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('ul.entries')];
  const first = host.querySelector<HTMLElement>('.entry');

  if (first === null) {
    return () => undefined;
  }

  const scroller = scrollParent(first);
  const viewTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;

  if (scroller.scrollTop <= 0) {
    return () => undefined;
  }

  const anchors: Anchor[] = [];

  groups().forEach((list, group) => {
    for (const card of list.querySelectorAll<HTMLElement>('.entry')) {
      if (anchors.length >= MAX_ANCHORS) {
        return;
      }

      const {top, bottom} = card.getBoundingClientRect();

      if (bottom > viewTop && card.dataset['entryId'] !== undefined) {
        anchors.push({id: card.dataset['entryId'], group, top: top - viewTop});
      }
    }
  });

  return () => {
    const lists = groups();
    const shifts: number[] = [];

    for (const anchor of anchors) {
      const card = lists[anchor.group]?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(anchor.id)}"]`);

      if (card !== null && card !== undefined) {
        shifts.push(card.getBoundingClientRect().top - viewTop - anchor.top);
      }
    }

    const shift = sharedShift(shifts, anchors.length);

    if (shift !== null && Math.abs(shift) >= 1) {
      scroller.scrollTop += shift;
    }
  };
}

/** Whether a finger is on the list: the page is then left alone, as the transition log leaves its rows. */
export function watchTouch(host: HTMLElement): {down: () => boolean; stop: () => void} {
  let touching = false;
  const start = (): void => {
    touching = true;
  };
  const end = (event: Event): void => {
    touching = (event as TouchEvent).touches.length > 0;
  };

  host.addEventListener('touchstart', start, {passive: true});
  host.addEventListener('touchend', end, {passive: true});
  host.addEventListener('touchcancel', end, {passive: true});

  return {
    down: () => touching,
    stop: () => {
      host.removeEventListener('touchstart', start);
      host.removeEventListener('touchend', end);
      host.removeEventListener('touchcancel', end);
    },
  };
}
