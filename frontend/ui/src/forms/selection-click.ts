function selectionTouches(control: Element): boolean {
  // Chrome reports a selection inside a shadow root only on that root; the document sees an empty one at the host.
  const root = control.getRootNode() as Partial<Pick<Document, 'getSelection'>>;
  const selection = root.getSelection?.() ?? control.ownerDocument.getSelection();

  if (!selection || selection.isCollapsed) {
    return false;
  }

  for (let index = 0; index < selection.rangeCount; index += 1) {
    if (selection.getRangeAt(index).intersectsNode(control)) {
      return true;
    }
  }

  return false;
}

/** Pixels the pointer must travel between press and click to count as a drag; less is rounding or a shaking hand. */
const DRAG_DISTANCE = 3;

/**
 * Tells a click that ends a text selection from a click that means "change the control". People select the label
 * text of a switch, a checkbox and a radio by dragging over it, and the browser then ends the drag with a click on
 * the control, which must not flip it.
 *
 * The rule is: the pointer moved at least `DRAG_DISTANCE` since it was pressed, and the document has a selection
 * that touches the control. Each half alone is wrong. Movement alone swallows a click that jittered over the
 * track, where nothing is selectable. A selection alone swallows a double click, which selects a word without
 * moving, and a click on the track while the label still holds a selection from before. Together they say "this
 * press made a selection". The distance keeps the rounding between the fractional position of a press and the
 * whole one of its click, and a trembling hand, from counting as a drag; it needs no timer.
 *
 * Only the first click of a series can end a drag. The second click of a double click comes after the first has
 * changed the control, so two changes are right even when the mouse moved a little, or the person kept dragging.
 */
export class SelectionClickGuard {
  private press: {left: number; top: number} | null = null;

  constructor(host: HTMLElement) {
    host.addEventListener('pointerdown', this.onPointerDown);
  }

  /** True when this click is the end of a drag that selected text of `control`, and so changes nothing. */
  public endsSelection(event: MouseEvent, control: Element): boolean {
    const press = this.press;

    // The press is spent by the click it started; a click that never saw a press cannot be a drag.
    this.press = null;

    // `detail` is 0 for `click()`, for the click a keyboard press makes, and for the one an outer `<label for>`
    // sends, none of which can be a drag, whatever press an earlier gesture left behind. It is above 1 for the
    // later clicks of a series.
    if (!press || event.detail !== 1) {
      return false;
    }

    if (Math.hypot(event.clientX - press.left, event.clientY - press.top) < DRAG_DISTANCE) {
      return false;
    }

    return selectionTouches(control);
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    // A finger scrolls instead of selecting, and a tap ends where it began; touch keeps the plain click.
    this.press = event.pointerType === 'touch' ? null : {left: event.clientX, top: event.clientY};
  };
}
