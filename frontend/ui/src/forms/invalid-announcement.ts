/**
 * Says when a control that is only required and empty starts to be announced as wrong. A form with three empty
 * required fields should not read "invalid" to a screen reader before the person has touched any of them, so the
 * "empty" reason waits until the person changed the control, left it, or the form asked every control to check itself.
 * Every other reason (the author's word, a value the page set out of range) is announced at once.
 *
 * What tells the element, checked in Chromium: `input` and `change` are the person's own edits (a programmatic write
 * fires neither); `focusout` leaves; `invalid` is fired at the host by a form's submit (a click on the submit button
 * and `requestSubmit()`), `form.reportValidity()` and `form.checkValidity()`. A disabled control is skipped by the
 * form, so it gets no `invalid` event, and nothing waits on it.
 */
const TOUCH_EVENTS = ['input', 'change', 'invalid'] as const;

export interface InvalidAnnouncementOptions {
  /** Called when the answer may have changed. */
  requestUpdate: () => void;
  /**
   * A focus move that is not the person leaving, such as a select moving focus into its own panel. The control calls
   * `touch()` itself when it really is left.
   */
  isFocusOutIgnored?: () => boolean;
}

export class InvalidAnnouncement {
  private readonly host: HTMLElement;
  private readonly options: InvalidAnnouncementOptions;
  private touched = false;

  /** Listens on the host from the constructor on, so it survives a disconnect and a move in the tree. */
  constructor(host: HTMLElement, options: InvalidAnnouncementOptions) {
    this.host = host;
    this.options = options;

    for (const type of TOUCH_EVENTS) {
      host.addEventListener(type, this.onTouchEvent);
    }

    host.addEventListener('focusout', this.onFocusOut);

    // The page's word is the attribute, so a change of it has to reach the control's own answer.
    new MutationObserver(() => {
      options.requestUpdate();
    }).observe(host, {attributes: true, attributeFilter: ['aria-invalid']});
  }

  /** True once the person changed or left the control, or the form asked it to check. */
  public get isTouched(): boolean {
    return this.touched;
  }

  public touch(): void {
    if (this.touched) {
      return;
    }

    this.touched = true;

    this.options.requestUpdate();
  }

  /** A form reset starts over. */
  public reset(): void {
    if (!this.touched) {
      return;
    }

    this.touched = false;

    this.options.requestUpdate();
  }

  /**
   * The author's word from the host attribute: `true` or `false`, or `null` when there is none. No control writes
   * `aria-invalid` on its own host, so the attribute is always the page's (or `<mndw-field error>`'s); a control puts
   * its own answer into `ElementInternals` or the inner element, which the host attribute overrides.
   */
  public get authored(): boolean | null {
    const attribute = this.host.getAttribute('aria-invalid');

    return attribute === null ? null : attribute !== 'false';
  }

  private readonly onTouchEvent = (): void => {
    this.touch();
  };

  private readonly onFocusOut = (event: FocusEvent): void => {
    if (this.options.isFocusOutIgnored?.() === true) {
      return;
    }

    const next = event.relatedTarget;

    // Inside a shadow tree the target is retargeted to the host, which `contains` counts as inside.
    if (next instanceof Node && this.host.contains(next)) {
      return;
    }

    this.touch();
  };
}
