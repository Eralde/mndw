const WHITESPACE = /\s+/gu;

// Elements whose name never comes from their content, or whose content is not text a reader announces. For them only
// `aria-label` and `aria-labelledby` count: a `<textarea>`'s text content is its value, not its name.
const NAMED_WITHOUT_CONTENT: ReadonlySet<string> = new Set([
  'audio',
  'canvas',
  'iframe',
  'img',
  'input',
  'meter',
  'progress',
  'select',
  'svg',
  'textarea',
  'video',
]);

const NEVER_TEXT: ReadonlySet<string> = new Set(['script', 'style', 'template']);

export function normalizeName(text: string): string {
  return text.replace(WHITESPACE, ' ').trim();
}

function contentText(node: Node): string {
  let text = '';

  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent ?? '';

      continue;
    }

    if (!(child instanceof Element)) {
      continue;
    }

    if (
      child.getAttribute('aria-hidden') === 'true'
      || child.hasAttribute('hidden')
      || NEVER_TEXT.has(child.localName)
      || (typeof child.checkVisibility === 'function' && !child.checkVisibility({visibilityProperty: true}))
    ) {
      continue;
    }

    const label = normalizeName(child.getAttribute('aria-label') ?? '');

    text += label === '' ? contentText(child) : label;
  }

  return text;
}

/**
 * A `<label>` outranks the trigger's content and can name a custom element through `label[for]` in its root, so the
 * computed content name would not be the browser's name.
 */
function hasLabel(trigger: Element): boolean {
  const labels = (trigger as HTMLElement & {labels?: NodeListOf<HTMLLabelElement> | null}).labels;

  if (labels && labels.length > 0) {
    return true;
  }

  if (trigger.closest('label') !== null) {
    return true;
  }

  if (trigger.id === '') {
    return false;
  }

  const root = trigger.getRootNode();

  if (!('querySelectorAll' in root)) {
    return false;
  }

  const labelsInRoot = (root as Document | DocumentFragment | Element).querySelectorAll('label[for]');

  return [...labelsInRoot].some((label) => label.getAttribute('for') === trigger.id);
}

function referencedText(trigger: Element): string | null {
  const ids = normalizeName(trigger.getAttribute('aria-labelledby') ?? '')
    .split(' ')
    .filter((id) => id !== '');

  if (ids.length === 0) {
    return null;
  }

  const root = trigger.getRootNode();
  const parts: string[] = [];

  for (const id of ids) {
    const referenced = 'getElementById' in root ? (root as Document | ShadowRoot).getElementById(id) : null;

    // A target outside the trigger can change without the trigger's observer seeing it, so do not trust the
    // reference for a skip; the trigger stays described.
    if (referenced === null || !trigger.contains(referenced)) {
      return '';
    }

    const label = normalizeName(referenced.getAttribute('aria-label') ?? '');
    const text = label === '' ? normalizeName(contentText(referenced)) : label;

    if (text !== '') {
      parts.push(text);
    }
  }

  return parts.join(' ');
}

/**
 * The part of the accessible name computation that can be done from the DOM without a browser's accessibility tree:
 * `aria-labelledby` whose every id resolves inside the trigger, `aria-label`, then the trigger's visible text content
 * with `aria-hidden`, `hidden`, and CSS-hidden subtrees left out and a descendant's `aria-label` standing for that
 * descendant.
 *
 * The skip in the tooltip assumes the name comes from `aria-label`, an `aria-labelledby` target inside the trigger,
 * or visible content. A trigger with a `<label>` (native `labels`, a wrapping label, or `label[for]` in its root) or
 * an `aria-labelledby` target outside the trigger returns `''` and is still described. A trigger whose label text is
 * hidden by CSS needs an `aria-label` to have a name at all; hidden text is left out when this runs, but a
 * media-query change can hide it later without the observer noticing. Other sources not read here — `title`, `alt`, a
 * `value`, a name computed inside a shadow root — are not part of the computed name.
 */
export function accessibleNameOf(trigger: Element): string {
  if (hasLabel(trigger)) {
    return '';
  }

  const referenced = referencedText(trigger);

  if (referenced !== null) {
    return referenced;
  }

  const label = normalizeName(trigger.getAttribute('aria-label') ?? '');

  if (label !== '') {
    return label;
  }

  return NAMED_WITHOUT_CONTENT.has(trigger.localName) ? '' : normalizeName(contentText(trigger));
}
