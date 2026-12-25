const MIN_SCROLL_PER_SECOND = 45;
const MAX_SCROLL_PER_SECOND = 840;

export const EDGE_SCROLL_ZONE = 56;

export const edgeScrollSpeed = (pointerY: number, top: number, bottom: number, zone = EDGE_SCROLL_ZONE): number => {
  const upper = pointerY < top + zone;
  const lower = pointerY > bottom - zone;

  if (!upper && !lower) {
    return 0;
  }

  const towardTop = upper && (!lower || pointerY - top <= bottom - pointerY);
  const penetration = towardTop ? top + zone - pointerY : pointerY - (bottom - zone);
  const progress = Math.max(0, Math.min(1, penetration / zone));
  const speed = MIN_SCROLL_PER_SECOND + (MAX_SCROLL_PER_SECOND - MIN_SCROLL_PER_SECOND) * progress ** 2;

  return towardTop ? -speed : speed;
};

const nextParent = (element: Element): Element | null => {
  if (element.parentElement !== null) {
    return element.parentElement;
  }

  const root = element.getRootNode();

  return root instanceof ShadowRoot ? root.host : null;
};

export const findScrollParent = (element: HTMLElement | undefined): HTMLElement | undefined => {
  let node: Element | null = element === undefined ? null : nextParent(element);

  while (node !== null) {
    if (node instanceof HTMLElement) {
      const overflow = getComputedStyle(node).overflowY;

      if (
        (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay')
        && node.scrollHeight > node.clientHeight
      ) {
        return node;
      }
    }

    node = nextParent(node);
  }

  return undefined;
};
