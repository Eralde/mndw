/**
 * The hint a control carries: the text of the `<mndw-tooltip>` around it. Svelte sets `text` as a property once the
 * element is defined and as an attribute before, so a test reads both.
 */
export function hintOf(control: Element | null | undefined): string | null | undefined {
  const tooltip = control?.closest<HTMLElement & {text?: string}>('mndw-tooltip');

  return tooltip?.text ?? tooltip?.getAttribute('text');
}

/** True when the control or an ancestor is `aria-hidden`, which takes the control out of the accessibility tree. */
export function isHiddenFromAssistiveTech(control: Element | null | undefined): boolean {
  for (let element = control ?? null; element !== null; element = element.parentElement) {
    if (element.getAttribute('aria-hidden') === 'true') {
      return true;
    }
  }

  return false;
}
