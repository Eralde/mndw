/** Pointer and selection steps of a drag over a label, for the tests of the controls that guard their click. */

export function pointerDown(target: Element, clientX: number, clientY: number, pointerType = 'mouse'): void {
  target.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, clientX, clientY, pointerType}));
}

/** A click as a mouse sends it: `detail` counts the clicks of a multiple click, and is 0 only for `click()`. */
export function pointerClick(target: Element, clientX: number, clientY: number, detail = 1): MouseEvent {
  const event = new MouseEvent(
    'click',
    {bubbles: true, cancelable: true, composed: true, clientX, clientY, detail},
  );

  target.dispatchEvent(event);

  return event;
}

/** What a drag leaves behind: the characters `start` to `end` of the text node selected. */
export function selectText(node: Node, start = 0, end = node.textContent?.length ?? 0): void {
  const range = document.createRange();

  range.setStart(node, start);
  range.setEnd(node, end);

  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
}

export function clearSelection(): void {
  document.getSelection()?.removeAllRanges();
}
