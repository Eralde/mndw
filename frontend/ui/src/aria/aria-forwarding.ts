import {
  elementById,
  flattenedTextFrom,
  forwardedLabel,
  labelTextFrom,
  normalizeText,
  searchRoot,
  setOrRemove,
  splitIdRefs,
} from './aria-resolve.js';

/**
 * Every ARIA attribute an element may forward from its host to the inner element that carries the role.
 * This is the one list; each element names the subset it supports (`forward`), and the author docs print
 * the same subsets. Elements that keep their ARIA on the host through `ElementInternals` do not use it.
 *
 * - `plain`: the host attribute is copied as it is, and removed when the host attribute goes.
 * - `idrefs`: the host attribute is an IDREF list. A reference cannot cross the shadow boundary as an
 *   attribute, so it is resolved in the host's own tree, either to elements through the ARIA reflection
 *   property named here, or, where the engine lacks it or the element asks for text, to text.
 */
export const ARIA_ATTRIBUTES = {
  'aria-label': {kind: 'plain'},
  'aria-description': {kind: 'plain'},
  'aria-current': {kind: 'plain'},
  'aria-expanded': {kind: 'plain'},
  'aria-pressed': {kind: 'plain'},
  'aria-haspopup': {kind: 'plain'},
  'aria-keyshortcuts': {kind: 'plain'},
  'aria-roledescription': {kind: 'plain'},
  'aria-busy': {kind: 'plain'},
  'aria-disabled': {kind: 'plain'},
  'aria-controls': {kind: 'idrefs', reflection: 'ariaControlsElements'},
  'aria-describedby': {kind: 'idrefs', reflection: 'ariaDescribedByElements'},
  'aria-labelledby': {kind: 'idrefs', reflection: 'ariaLabelledByElements'},
} as const;

export type AriaForwardedName = keyof typeof ARIA_ATTRIBUTES;

type ReflectionProperty = 'ariaControlsElements' | 'ariaDescribedByElements' | 'ariaLabelledByElements';

interface AriaForwardingHost extends HTMLElement {
  requestUpdate: () => void;
}

/** The host attributes a controller reacts to: the forwarded names and the element's own. */
export function ariaObservedAttributes(options: Pick<AriaForwardingOptions, 'forward' | 'watch'>): string[] {
  return [...new Set<string>([...options.forward, ...(options.watch ?? [])])];
}

export interface AriaForwardingOptions {
  /** The subset of {@link ARIA_ATTRIBUTES} this element forwards. */
  forward: readonly AriaForwardedName[];
  /**
   * How `aria-labelledby` and `aria-describedby` reach the inner element. `elements` (default) uses ARIA
   * reflection where the engine has it, so the inner element keeps its own content as the name unless the
   * author names it. `text` always resolves to text: the inner `aria-label` and `aria-description` carry it.
   */
  idrefs?: 'elements' | 'text';
  /** The element's own name property, used when the author set neither `aria-labelledby` nor `aria-label`. */
  ownName?: () => string;
  /** Where the name comes from when the author set none of the above and `ownName` is empty. */
  labels?: () => readonly Element[];
  /** Without `aria-description` support, fold the description into the forwarded `aria-label`. */
  foldDescription?: boolean;
  /**
   * `false` when the element lists the forwarded and watched names in its own `observedAttributes` and requests an
   * update from `attributeChangedCallback` (see {@link ariaObservedAttributes}). A change then lands in the same
   * update as a Lit property would, so `await element.updateComplete` covers it; the default observer does not.
   */
  observeHost?: boolean;
  /** Host attributes the element reads itself; changing one re-runs the element's update. */
  watch?: readonly string[];
  /** Values the element computes itself, written to the inner element after the forwarded ones. */
  computed?: Readonly<Record<string, () => string>>;
}

/** What one resolve pass touched: the nodes whose text it read, and the ids that had no element yet. */
class References {
  public readonly root: Document | ShadowRoot | null;
  public readonly contentTargets = new Set<Node>();
  public readonly unresolved = new Set<string>();
  private readonly host: Element;

  constructor(host: Element, root: Document | ShadowRoot | null) {
    this.host = host;
    this.root = root;
  }

  public elementsOf(idrefs: string | null): Element[] {
    const elements: Element[] = [];

    for (const id of splitIdRefs(idrefs)) {
      const element = this.root ? elementById(this.root, id) : null;

      if (element) {
        elements.push(element);
      } else {
        this.unresolved.add(id);
      }
    }

    return elements;
  }

  /**
   * Text of the referenced elements over the flattened tree, minus this host. The elements and the shadow roots the
   * text came from are remembered so a change in their text re-resolves.
   */
  public textOf(idrefs: string | null): string {
    return this.elementsOf(idrefs)
      .map((element) => {
        this.contentTargets.add(element);

        return normalizeText(flattenedTextFrom(element, this.host, (shadow) => this.contentTargets.add(shadow)));
      })
      .filter((text) => text !== '')
      .join(' ');
  }

  public watch(nodes: readonly Node[]): void {
    for (const node of nodes) {
      this.contentTargets.add(node);
    }
  }
}

/**
 * Carries author ARIA across the shadow boundary to the inner element a screen reader actually reports.
 * The host keeps no copy: attributes are read from the host on every {@link sync}, so a removal on the host
 * removes the attribute inside. The element calls `connect`/`disconnect` with its own lifecycle and `sync`
 * after each render.
 */
export class AriaForwardingController {
  private readonly host: AriaForwardingHost;
  private readonly options: AriaForwardingOptions;
  private readonly forwarded: ReadonlySet<AriaForwardedName>;
  private readonly hostObserver: MutationObserver;
  private readonly referenceObserver: MutationObserver;
  private readonly rootObserver: MutationObserver;
  private pending: {root: Document | ShadowRoot; ids: ReadonlySet<string>} | null = null;

  constructor(host: AriaForwardingHost, options: AriaForwardingOptions) {
    this.host = host;
    this.options = options;
    this.forwarded = new Set(options.forward);
    this.hostObserver = new MutationObserver(this.onMutation);
    this.referenceObserver = new MutationObserver(this.onMutation);
    this.rootObserver = new MutationObserver(this.onRootMutation);
  }

  public connect(): void {
    if (this.options.observeHost === false) {
      return;
    }

    this.hostObserver.observe(
      this.host,
      {attributes: true, attributeFilter: [...ariaObservedAttributes(this.options)]},
    );
  }

  public disconnect(): void {
    this.hostObserver.disconnect();
    this.referenceObserver.disconnect();
    this.rootObserver.disconnect();

    this.pending = null;
  }

  public sync(target: Element): void {
    const root = searchRoot(this.host);
    const references = new References(this.host, root);

    for (const name of this.options.forward) {
      if (ARIA_ATTRIBUTES[name].kind === 'plain' && name !== 'aria-label' && name !== 'aria-description') {
        setOrRemove(target, name, this.host.getAttribute(name) ?? '');
      }
    }

    this.syncControls(target, references);
    this.syncNameAndDescription(target, references);

    for (const [name, compute] of Object.entries(this.options.computed ?? {})) {
      setOrRemove(target, name, compute());
    }

    this.observeReferences(references);
  }

  /**
   * The name {@link sync} gives the inner element, for a part that shows it somewhere else (a sheet heading), so the
   * two never come from different rules.
   */
  public accessibleName(): string {
    return this.resolveName(new References(this.host, searchRoot(this.host)), false);
  }

  private syncControls(target: Element, references: References): void {
    if (!this.forwarded.has('aria-controls')) {
      return;
    }

    const idrefs = this.host.getAttribute('aria-controls');

    if (this.reflect(target, 'ariaControlsElements', idrefs, references)) {
      return;
    }

    // Without reflection the string is all there is; the association may not reach assistive technology.
    setOrRemove(target, 'aria-controls', splitIdRefs(idrefs).join(' '));
  }

  private syncNameAndDescription(target: Element, references: References): void {
    const labelledbyByElements = this.forwarded.has('aria-labelledby')
      && this.reflect(target, 'ariaLabelledByElements', this.host.getAttribute('aria-labelledby'), references);
    const describedbyByElements = this.forwarded.has('aria-describedby')
      && this.reflect(target, 'ariaDescribedByElements', this.host.getAttribute('aria-describedby'), references);

    if (this.forwarded.has('aria-label') || this.forwarded.has('aria-labelledby')) {
      const name = this.resolveName(references, labelledbyByElements);
      const description = this.resolveDescription(references, describedbyByElements);
      const label = this.options.foldDescription === true ? forwardedLabel(name, description) : name;

      setOrRemove(target, 'aria-label', label);
      setOrRemove(target, 'aria-description', description);
    } else if (this.forwarded.has('aria-description') || this.forwarded.has('aria-describedby')) {
      setOrRemove(target, 'aria-description', this.resolveDescription(references, describedbyByElements));
    }
  }

  private resolveName(references: References, byElements: boolean): string {
    if (this.forwarded.has('aria-labelledby') && !byElements && this.host.hasAttribute('aria-labelledby')) {
      return references.textOf(this.host.getAttribute('aria-labelledby'));
    }

    if (this.forwarded.has('aria-label') && this.host.hasAttribute('aria-label')) {
      return normalizeText(this.host.getAttribute('aria-label'));
    }

    const ownName = normalizeText(this.options.ownName?.());

    if (ownName !== '') {
      return ownName;
    }

    const labels = this.options.labels?.() ?? [];

    references.watch(labels);

    return labelTextFrom(labels);
  }

  private resolveDescription(references: References, byElements: boolean): string {
    if (this.forwarded.has('aria-describedby') && !byElements && this.host.hasAttribute('aria-describedby')) {
      return references.textOf(this.host.getAttribute('aria-describedby'));
    }

    return this.forwarded.has('aria-description') ? normalizeText(this.host.getAttribute('aria-description')) : '';
  }

  /**
   * Sets the references as elements when the engine supports the property (and the element did not ask for
   * text); returns whether it did. The property manages the content attribute itself: touching the attribute
   * afterwards would null the elements again, so it is never written on this path. Clearing is assigning null.
   */
  private reflect(
    target: Element,
    property: ReflectionProperty,
    idrefs: string | null,
    references: References,
  ): boolean {
    if (this.options.idrefs === 'text' && property !== 'ariaControlsElements') {
      return false;
    }

    // Feature detection only: with the property in the DOM lib typings a plain `in` would narrow to `never`.
    if (!(property in (target as unknown as object))) {
      return false;
    }

    const elements = references.elementsOf(idrefs);

    (target as unknown as Record<ReflectionProperty, Element[] | null>)[property] = elements.length > 0
      ? elements
      : null;

    return true;
  }

  /**
   * Observed set = exactly what the last resolve read, rebuilt every time. Text of a resolved target is watched.
   * While some id has no element yet, the root is watched for ids, but that only wakes the host when one of the
   * missing ids now resolves: an `aria-controls` that points at a panel that is closed for hours must not make the
   * button re-render on every unrelated change of the page.
   */
  private observeReferences(references: References): void {
    this.referenceObserver.disconnect();
    this.rootObserver.disconnect();

    this.pending = null;

    if (!this.host.isConnected) {
      return;
    }

    for (const node of references.contentTargets) {
      this.referenceObserver.observe(node, {childList: true, subtree: true, characterData: true});
    }

    if (references.root && references.unresolved.size > 0) {
      this.pending = {root: references.root, ids: references.unresolved};

      this.rootObserver.observe(
        references.root,
        {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['id'],
        },
      );
    }
  }

  private readonly onMutation = (): void => {
    this.host.requestUpdate();
  };

  private readonly onRootMutation = (): void => {
    const pending = this.pending;

    if (pending && [...pending.ids].some((id) => elementById(pending.root, id) !== null)) {
      this.host.requestUpdate();
    }
  };
}
