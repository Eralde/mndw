export const MNDW_OPTION_TAG = 'mndw-option';
/** @internal */
export const MNDW_OPTION_CHANGE_EVENT = 'mndwoptionchange';

export class MndwOption extends HTMLElement {
  public static observedAttributes: string[] = ['value', 'disabled'];

  private observer: MutationObserver | null = null;
  private skipNextTextMutation = false;

  public override get textContent(): string {
    return super.textContent;
  }

  public override set textContent(next: string) {
    const previous = super.textContent;

    super.textContent = next;

    if (previous !== next) {
      this.skipNextTextMutation = true;

      this.announce();
    }
  }

  public get value(): string {
    return this.getAttribute('value') ?? '';
  }

  public set value(next: string) {
    this.setAttribute('value', next);
  }

  public get disabled(): boolean {
    return this.hasAttribute('disabled');
  }

  public set disabled(next: boolean) {
    this.toggleAttribute('disabled', next);
  }

  public connectedCallback(): void {
    if (!this.observer && typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver(() => {
        if (this.skipNextTextMutation) {
          this.skipNextTextMutation = false;

          return;
        }

        this.announce();
      });
    }

    if (this.observer && typeof this.observer.observe === 'function') {
      this.observer.observe(this, {characterData: true, childList: true, subtree: true});
    }
  }

  public disconnectedCallback(): void {
    this.observer?.disconnect();
  }

  public attributeChangedCallback(_name: string, previous: string | null, next: string | null): void {
    if (previous === next) {
      return;
    }

    this.announce();
  }

  private announce(): void {
    this.dispatchEvent(new CustomEvent(MNDW_OPTION_CHANGE_EVENT, {bubbles: true, composed: false}));
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-option': MndwOption;
  }
}
