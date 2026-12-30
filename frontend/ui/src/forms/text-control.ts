import {AriaForwardingController} from '../aria/aria-forwarding.js';
import {searchRoot} from '../aria/aria-resolve.js';
import type {FormAssociatedController} from './form-associated.js';
import {InvalidAnnouncement} from './invalid-announcement.js';

// The resolvers moved to `aria/aria-resolve.ts`; they stay importable from here for the text controls.
export {
  accessibleTextFrom,
  forwardedLabel,
  idRefsTextFrom,
  labelTextFrom,
  normalizeText,
  searchRoot,
  setOrRemove,
} from '../aria/aria-resolve.js';

/**
 * The native element a text control wraps. Both are focusable, both compute their own constraint
 * validity, and both are what the accessibility tree actually reports.
 */
export type TextControlElement = HTMLInputElement | HTMLTextAreaElement;

interface TextControlHost extends HTMLElement {
  requestUpdate: () => void;
}

/** The browser computes these on the inner element; the host mirrors rather than duplicates them. */
export function validityFlagsFrom(validity: ValidityState): ValidityStateFlags {
  return {
    badInput: validity.badInput,
    patternMismatch: validity.patternMismatch,
    rangeOverflow: validity.rangeOverflow,
    rangeUnderflow: validity.rangeUnderflow,
    stepMismatch: validity.stepMismatch,
    tooLong: validity.tooLong,
    tooShort: validity.tooShort,
    typeMismatch: validity.typeMismatch,
    valueMissing: validity.valueMissing,
  };
}

export interface TextAnnouncementOptions<Host extends HTMLElement> {
  formState: FormAssociatedController<Host>;
  isInvalid: () => boolean;
}

/**
 * Name, description, and invalid state have to cross the shadow boundary as strings, because the
 * element a screen reader reports is the inner one and IDREFs do not resolve into another tree.
 * Shared by every text-family control; what stays per-control is the inner element and its editing
 * behavior.
 */
export class TextAnnouncementController<Host extends TextControlHost> {
  private readonly host: Host;
  private readonly options: TextAnnouncementOptions<Host>;
  private readonly forwarding: AriaForwardingController;
  private readonly touched: InvalidAnnouncement;

  constructor(host: Host, options: TextAnnouncementOptions<Host>) {
    this.host = host;
    this.options = options;
    this.touched = new InvalidAnnouncement(
      host,
      {
        requestUpdate: () => {
          host.requestUpdate();
        },
      },
    );
    this.forwarding = new AriaForwardingController(
      host,
      {
        forward: [
          'aria-label',
          'aria-labelledby',
          'aria-description',
          'aria-describedby',
          'aria-keyshortcuts',
          'aria-roledescription',
          'aria-busy',
        ],
        idrefs: 'text',
        labels: () => this.labels,
        foldDescription: true,
        // `id` matters because a `<label for>` finds the host by it; invalid and required are read below.
        watch: ['id', 'aria-invalid', 'aria-required'],
        computed: {'aria-invalid': () => (this.announcedInvalid() ? 'true' : '')},
      },
    );
  }

  public connect(): void {
    this.forwarding.connect();
  }

  public disconnect(): void {
    this.forwarding.disconnect();
  }

  /** A consumer's `aria-required` announces the same thing the property does, so it counts too. */
  public get hasAriaRequired(): boolean {
    return this.host.getAttribute('aria-required') === 'true';
  }

  public get labels(): HTMLLabelElement[] {
    const labels = this.options.formState.labels;

    if (labels.length > 0) {
      return labels;
    }

    // Form-associated custom elements are labelable by specification, but not every DOM
    // implementation resolves `internals.labels` for them; fall back to the `for` association.
    const root = searchRoot(this.host);

    if (!root || this.host.id === '') {
      return [];
    }

    return [...root.querySelectorAll('label')].filter((label) => label.htmlFor === this.host.id);
  }

  public sync(inner: TextControlElement): void {
    this.forwarding.sync(inner);
  }

  /** A form reset: an empty required control is not announced again until it is touched. */
  public reset(): void {
    this.touched.reset();
  }

  /**
   * Highest first: the host attribute a consumer or `<mndw-field>` set, the property, then validity. A value that is
   * only empty waits for the person; any other reason (a number the page set out of range) is wrong from the start.
   */
  private announcedInvalid(): boolean {
    const authored = this.touched.authored;

    if (authored !== null) {
      return authored;
    }

    if (this.options.isInvalid()) {
      return true;
    }

    const validity = this.options.formState.internals?.validity;

    if (!validity || validity.valid) {
      return false;
    }

    return this.touched.isTouched || !validity.valueMissing;
  }
}

/**
 * "On commit" timing, shared by every text control: a change is only announced when the value
 * differs from what it was when the control gained focus, so tabbing through an untouched form
 * fires nothing. What differs per control is which gestures commit — blur for both, Enter for
 * `<mndw-input>` only, since Enter inserts a newline in a textarea.
 */
export class CommitTracker {
  private readonly onCommit: (value: string) => void;
  private baseline: string | null = null;
  private fromUserInput = false;

  constructor(onCommit: (value: string) => void) {
    this.onCommit = onCommit;
  }

  public captureBaseline(value: string): void {
    this.baseline = value;
  }

  public releaseBaseline(): void {
    this.baseline = null;
  }

  public markUserInput(): void {
    this.fromUserInput = true;
  }

  /**
   * A programmatic write while focused replaces the baseline, so a later blur does not synthesize a
   * change the user never made; a write from the user-input handler leaves the baseline alone.
   */
  public syncValue(value: string): void {
    if (this.fromUserInput) {
      this.fromUserInput = false;

      return;
    }

    if (this.baseline !== null) {
      this.baseline = value;
    }
  }

  public commit(value: string): void {
    if (this.baseline === null || this.baseline === value) {
      return;
    }

    this.baseline = value;

    this.onCommit(value);
  }
}
