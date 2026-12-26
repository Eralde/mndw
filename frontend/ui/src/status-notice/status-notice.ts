import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {hostTypography} from '../styles/base.js';

export const MNDW_STATUS_NOTICE_TAG = 'mndw-status-notice';

export type MndwStatusNoticeTone = 'info' | 'warning' | 'error';

/**
 * Notice with a message, optional details and optional actions. It owns presentation and what a screen
 * reader announces; the caller owns the content, every timer and every request.
 *
 * Only the default slot (the message) sits in a live region. `details` and `actions` are outside it, so
 * a countdown the caller updates in `details` is never announced and the actions keep their normal place
 * in the tab order. The region is one wrapper that stays the same node when the message or tone changes:
 * a re-created region would drop or repeat the announcement. `error` uses `role="alert"` (assertive); `info`
 * and `warning` use `role="status"` (polite).
 *
 * The tinted box (padding, border, background) is drawn only while the message has text. With no message the
 * region stays rendered and empty, so a caller can keep the element mounted and fill the message later, which
 * is what makes a first `status` announcement reliable.
 */
export class MndwStatusNotice extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    tone: {type: String, reflect: true},
    hasMessage: {state: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      display: block;
      box-sizing: border-box;
      min-width: 0;
      color: var(--mndw-info);
    }

    :host([hidden]) {
      display: none;
    }

    :host([tone='warning']) {
      color: var(--mndw-warning);
    }

    :host([tone='error']) {
      color: var(--mndw-danger);
    }

    .notice {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--mndw-space-2);
      box-sizing: border-box;
      min-width: 0;
    }

    .notice.box {
      padding: var(--mndw-space-3);
      border: var(--mndw-border-w) solid var(--mndw-info);
      border-radius: var(--mndw-radius-md);
      background: var(--mndw-info-bg);
    }

    :host([tone='warning']) .notice.box {
      border-color: var(--mndw-warning);
      background: var(--mndw-warning-bg);
    }

    :host([tone='error']) .notice.box {
      border-color: var(--mndw-danger);
      background: var(--mndw-danger-bg);
    }

    .message {
      flex: 1 1 12rem;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .actions {
      display: flex;
      flex: 0 0 auto;
      flex-wrap: wrap;
      gap: var(--mndw-space-2);
    }

    .details {
      flex: 1 1 100%;
      min-width: 0;
      overflow-wrap: anywhere;
      font: var(--mndw-type-caption);
    }

    [hidden] {
      display: none;
    }
  `;

  declare public tone: MndwStatusNoticeTone;

  declare private hasMessage: boolean;

  private observer: MutationObserver | undefined;

  constructor() {
    super();

    this.tone = 'info';
    this.hasMessage = false;
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.syncMessage();

    // slotchange does not fire when a caller only changes the text of a slotted element.
    this.observer = new MutationObserver(this.syncMessage);

    this.observer.observe(this, {childList: true, characterData: true, subtree: true, attributeFilter: ['slot']});
  }

  public override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.observer?.disconnect();

    this.observer = undefined;
  }

  protected override render(): TemplateResult {
    const role = this.tone === 'error' ? 'alert' : 'status';

    return html`
      <div part="notice" class=${this.hasMessage ? 'notice box' : 'notice'}>
        <div part="message" class="message" role=${role} aria-atomic="true">
          <slot @slotchange=${this.syncMessage}></slot>
        </div>
        <div part="actions" class="actions" ?hidden=${!this.hasSlotted('actions')}>
          <slot name="actions" @slotchange=${this.onSlotChange}></slot>
        </div>
        <div part="details" class="details" ?hidden=${!this.hasSlotted('details')}>
          <slot name="details" @slotchange=${this.onSlotChange}></slot>
        </div>
      </div>
    `;
  }

  private hasSlotted(name: string): boolean {
    return [...this.children].some((child) => child.slot === name);
  }

  // The default slot holds a message only when it has text: whitespace, empty elements and comments (the anchors
  // frameworks leave for a false `v-if` or `@if`) do not count.
  private readonly syncMessage = (): void => {
    const next = [...this.childNodes].some((node) =>
      (node.nodeType === Node.TEXT_NODE || (node instanceof Element && node.slot === ''))
      && (node.textContent ?? '').trim() !== ''
    );

    if (next !== this.hasMessage) {
      this.hasMessage = next;
    }
  };

  private readonly onSlotChange = (): void => {
    this.requestUpdate();
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-status-notice': MndwStatusNotice;
  }
}
