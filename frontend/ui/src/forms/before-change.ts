const BEFORE_CHANGE_EVENT = 'mndwbeforechange';

/**
 * Events whose dispatch has returned, with the tag of the element they were dispatched on: a `preventDefault()` on
 * them can no longer stop anything. The tag is recorded because `event.target` is cleared, or retargeted, once
 * dispatch ends inside a shadow root.
 */
const finishedEvents = new WeakMap<Event, string>();

/**
 * Fired by `<mndw-switch>` and `<mndw-checkbox>` on a user toggle, before the control flips.
 *
 * It is cancelable and does not bubble, like `beforetoggle`. `checked` is the value the control would take; the
 * control itself still holds the old one, so `event.currentTarget.checked` is the current state.
 * Call `preventDefault()` synchronously inside the listener: the control flips, and fires `input` and `change`,
 * as soon as dispatch returns. A caller that needs confirmation cancels, asks, and then applies the change itself.
 */
export class MndwBeforeChangeEvent extends Event {
  /** The `checked` value the control takes if the event is not canceled. */
  public readonly checked: boolean;

  constructor(checked: boolean) {
    super(BEFORE_CHANGE_EVENT, {cancelable: true});

    this.checked = checked;
  }

  public override preventDefault(): void {
    if (finishedEvents.has(this) && !this.defaultPrevented) {
      const localName = finishedEvents.get(this);
      const host = localName ? `<${localName}>` : 'the control';

      console.error(
        `[mndw] preventDefault() on mndwbeforechange was called after dispatch finished, so ${host} has already `
          + 'changed. Call preventDefault() synchronously in the listener (before any await), then ask, then apply '
          + 'the change yourself.',
      );
    }

    super.preventDefault();
  }
}

/** Dispatches `mndwbeforechange`; returns false when a listener canceled it. */
export function dispatchBeforeChange(host: HTMLElement, checked: boolean): boolean {
  const event = new MndwBeforeChangeEvent(checked);

  host.dispatchEvent(event);
  finishedEvents.set(event, host.localName);

  return !event.defaultPrevented;
}
