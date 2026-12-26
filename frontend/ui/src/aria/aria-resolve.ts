/*
 * Pure DOM helpers that turn ARIA references into text. An IDREF cannot cross a shadow boundary, so what a
 * screen reader reads off the inner element has to be resolved on the host side first.
 */

const NON_TEXT_ELEMENTS: ReadonlySet<string> = new Set(['style', 'script', 'template']);
const TOKEN_SEPARATOR = /\s+/u;
const WHITESPACE_RUN = /\s+/gu;

/** ARIA reflection tells us whether the engine knows `aria-description` at all. */
export const SUPPORTS_ARIA_DESCRIPTION = 'ariaDescription' in Element.prototype;

/** `instanceof Document` is unreliable across DOM implementations; probe the capability instead. */
export function searchRoot(node: Node): Document | ShadowRoot | null {
  const root = node.getRootNode() as Document | ShadowRoot;

  return typeof root.querySelectorAll === 'function' ? root : null;
}

export function elementById(root: Document | ShadowRoot, id: string): Element | null {
  if (typeof root.getElementById === 'function') {
    return root.getElementById(id);
  }

  return root.querySelector(`[id="${id}"]`);
}

/** The ids of an IDREF list attribute value; `null` and blank give none. */
export function splitIdRefs(idrefs: string | null): string[] {
  return (idrefs ?? '').split(TOKEN_SEPARATOR).filter((id) => id !== '');
}

/** An empty optional never reaches the DOM as an empty attribute. */
export function setOrRemove(target: Element, attribute: string, value: string): void {
  if (value === '') {
    target.removeAttribute(attribute);

    return;
  }

  if (target.getAttribute(attribute) !== value) {
    target.setAttribute(attribute, value);
  }
}

export function normalizeText(value: string | null | undefined): string {
  return (value ?? '').replace(WHITESPACE_RUN, ' ').trim();
}

/**
 * `textContent` for everything the accessibility tree would read, minus `aria-hidden` subtrees —
 * `<mndw-field>`'s required marker is one, and raw `textContent` would announce its `*`. Not
 * `innerText`: CSS must not decide, so a label styled `display: none` still contributes.
 */
export function accessibleTextFrom(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }

  if ((node as Element).getAttribute('aria-hidden') === 'true') {
    return '';
  }

  let text = '';

  for (const child of node.childNodes) {
    text += accessibleTextFrom(child);
  }

  return text;
}

/**
 * Like {@link accessibleTextFrom}, but over the flattened tree: an element with an open shadow root contributes that
 * root, with each slot replaced by what is assigned to it (or its fallback content). The browser reads a description
 * the same way, so the text of `<mndw-tooltip>`'s description child counts (its `aria-hidden` bubble does not).
 * `exclude` is the element that carries the reference: it contributes nothing, otherwise a button described by its
 * own tooltip would be described by its own text. `onShadowRoot` lets the caller watch every shadow root the text came
 * from.
 */
export function flattenedTextFrom(
  node: Node,
  exclude: Node | null,
  onShadowRoot?: (root: ShadowRoot) => void,
): string {
  if (node === exclude) {
    return '';
  }

  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return '';
  }

  const element = node as Element;

  // Not text a reader hears; an engine without constructable stylesheets keeps Lit's `<style>` in the shadow root.
  if (NON_TEXT_ELEMENTS.has(element.localName) || element.getAttribute('aria-hidden') === 'true') {
    return '';
  }

  let children: Iterable<Node> = node.childNodes;

  if (element.localName === 'slot' && typeof (element as HTMLSlotElement).assignedNodes === 'function') {
    const assigned = (element as HTMLSlotElement).assignedNodes({flatten: true});

    children = assigned.length > 0 ? assigned : node.childNodes;
  } else if (element.shadowRoot) {
    onShadowRoot?.(element.shadowRoot);

    children = element.shadowRoot.childNodes;
  }

  let text = '';

  for (const child of children) {
    text += flattenedTextFrom(child, exclude, onShadowRoot);
  }

  return text;
}

/** Accessible-name computation joins every label in DOM order, not just the first. */
export function labelTextFrom(labels: readonly Element[]): string {
  return labels
    .map((label) => normalizeText(accessibleTextFrom(label)))
    .filter((text) => text !== '')
    .join(' ');
}

/** Missing ids are skipped silently: a stale IDREF is common mid-render and must not be announced. */
export function idRefsTextFrom(root: Document | ShadowRoot | null, idrefs: string | null): string {
  if (!root || idrefs === null) {
    return '';
  }

  return splitIdRefs(idrefs)
    .map((id) => elementById(root, id))
    .filter((target): target is Element => target !== null)
    .map((target) => normalizeText(accessibleTextFrom(target)))
    .filter((text) => text !== '')
    .join(' ');
}

/**
 * Where `aria-description` is unsupported the description is folded into the forwarded name — safe
 * only because the inner element carries no competing `aria-labelledby` and the control owns it.
 */
export function forwardedLabel(
  name: string,
  description: string,
  supportsAriaDescription: boolean = SUPPORTS_ARIA_DESCRIPTION,
): string {
  if (supportsAriaDescription) {
    return name;
  }

  return [name, description].filter((text) => text !== '').join(' ');
}
