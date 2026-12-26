import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {type MndwControlSize, controlSize, hostTypography, textHover} from '../styles/base.js';
import {MNDW_TAB_PANEL_TAG, type MndwTabPanel} from './tab-panel.js';
import {MNDW_TAB_TAG, type MndwTab} from './tab.js';

export const MNDW_TABS_TAG = 'mndw-tabs';
export const MNDW_TAB_CHANGE_EVENT = 'mndwtabchange';

export interface MndwTabChangeDetail {
  value: string;
}

/** Attributes the group writes onto its tabs, and therefore the only ones it may remove. */
const OWNED_TAB_ATTRIBUTES = ['role', 'aria-selected', 'aria-controls', 'aria-disabled', 'tabindex', 'slot'];

/** Attributes the group writes onto its panels. `hidden` is owned too — the group drives visibility. */
const OWNED_PANEL_ATTRIBUTES = ['role', 'aria-labelledby', 'hidden'];

/** Relationship inputs the group cannot see as property changes. */
const OBSERVED_ATTRIBUTES = ['id', 'for', 'disabled'];

const FORWARD_KEYS = ['ArrowRight'];
const BACKWARD_KEYS = ['ArrowLeft'];

/** Sub-pixel scroll positions must not leave a button showing for an edge that is already reached. */
const EDGE_TOLERANCE = 1;

/** A scroll button moves the row by less than its width, so the tab at the cut stays in sight as an anchor. */
const PAGE_RATIO = 0.8;

/** Pixels per line for a wheel that reports lines rather than pixels. */
const WHEEL_LINE_PX = 16;

interface Pairing {
  tabs: MndwTab[];
  panels: MndwTabPanel[];
  panelOf: Map<MndwTab, MndwTabPanel>;
}

/**
 * Container for a tab set. It carries no role of its own — making it the `tablist` would wrongly
 * include the panels — and instead owns an internal tablist, the active `value`, the APG keyboard
 * matrix, and every relationship attribute on its children.
 */
export class MndwTabs extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    // State, not configuration, so it does not reflect.
    value: {type: String},
    size: {type: String, reflect: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      display: block;
      min-width: 0;
    }

    ${controlSize}

    .frame {
      /*
       * The row is fully hidden under a scroll button (its width) and fades in over the fade width beyond it,
       * so no label shows through the chevron. A selected tab is kept clear of both.
       */
      --_mndw-tabs-nav: max(var(--mndw-target-min), 2rem);
      --_mndw-tabs-fade: 1.25rem;
      --_mndw-tabs-cut: calc(var(--_mndw-tabs-nav) + var(--_mndw-tabs-fade));

      position: relative;
      min-width: 0;
    }

    [part='tablist'] {
      display: flex;
      gap: var(--mndw-space-1);
      min-width: 0;
      max-width: 100%;
      overflow-x: auto;
      overflow-y: hidden;
      border-bottom: var(--mndw-border-w) solid var(--mndw-border);
      scroll-padding-inline: var(--_mndw-tabs-cut);
      scrollbar-width: none;
    }

    [part='tablist']::-webkit-scrollbar {
      display: none;
    }

    /* The mask is set only where the row is cut, so a row that fits is never masked. */
    [part='tablist'][data-fade-start] {
      mask-image: linear-gradient(to right, transparent var(--_mndw-tabs-nav), #000 var(--_mndw-tabs-cut));
    }

    [part='tablist'][data-fade-end] {
      mask-image: linear-gradient(to left, transparent var(--_mndw-tabs-nav), #000 var(--_mndw-tabs-cut));
    }

    [part='tablist'][data-fade-start][data-fade-end] {
      mask-image: linear-gradient(
        to right,
        transparent var(--_mndw-tabs-nav),
        #000 var(--_mndw-tabs-cut),
        #000 calc(100% - var(--_mndw-tabs-cut)),
        transparent calc(100% - var(--_mndw-tabs-nav))
      );
    }

    .nav {
      position: absolute;
      top: 0;
      bottom: var(--mndw-border-w);
      z-index: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      width: var(--_mndw-tabs-nav);
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--mndw-text-muted);
      cursor: pointer;
      font: inherit;
    }

    .nav[hidden] {
      display: none;
    }

    .nav:hover {
      ${textHover}
    }

    .nav-start {
      left: 0;
    }

    .nav-end {
      right: 0;
    }
  `;

  declare public value: string;
  declare public size: MndwControlSize;

  private readonly observer: MutationObserver;
  private resizeObserver: ResizeObserver | null = null;
  private readonly observedGeometry = new Set<Element>();
  private ownedTabs: MndwTab[] = [];
  private ownedPanels: MndwTabPanel[] = [];
  private readonly warnedPanels = new WeakSet<MndwTabPanel>();
  private readonly warnedTabs = new WeakSet<MndwTab>();

  constructor() {
    super();

    this.value = '';
    this.size = 'md';
    this.observer = new MutationObserver(this.onMutations);

    this.addEventListener('click', this.onClick);
    this.addEventListener('keydown', this.onKeyDown);
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.observer.observe(
      this,
      {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: OBSERVED_ATTRIBUTES,
      },
    );
    this.requestUpdate();
  }

  public override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.observer.disconnect();
    this.resizeObserver?.disconnect();

    this.resizeObserver = null;

    this.observedGeometry.clear();
    this.release(this.ownedTabs, this.ownedPanels);

    this.ownedTabs = [];
    this.ownedPanels = [];
  }

  protected override render(): TemplateResult {
    // The buttons are a pointer affordance and stay out of the accessibility tree: the tabs they reveal are all
    // in the DOM and reachable by arrow keys and the screen reader's own navigation, so labeled buttons would
    // only announce a duplicate way to do the same. `tabindex="-1"` keeps them out of the Tab order; a press on
    // one must not take the focus off the selected tab, or the arrow keys would stop working.
    return html`
      <div class="frame" @wheel=${this.onWheel}>
        <button
          type="button"
          class="nav nav-start"
          part="scroll-start"
          tabindex="-1"
          aria-hidden="true"
          hidden
          @mousedown=${this.keepFocus}
          @click=${this.scrollBackward}
        >
          <mndw-icon name="chevron-left"></mndw-icon>
        </button>
        <div part="tablist" role="tablist" aria-orientation="horizontal" @scroll=${this.updateOverflow}>
          <slot name="tab"></slot>
        </div>
        <button
          type="button"
          class="nav nav-end"
          part="scroll-end"
          tabindex="-1"
          aria-hidden="true"
          hidden
          @mousedown=${this.keepFocus}
          @click=${this.scrollForward}
        >
          <mndw-icon name="chevron-right"></mndw-icon>
        </button>
      </div>
      <slot></slot>
    `;
  }

  /**
   * `value` names the active tab, so an unmatched or disabled one resolves to whatever is really
   * selected rather than leaving the property lying about itself. Normalising here rather than in
   * `updated` keeps the write inside the current update instead of scheduling another.
   */
  protected override willUpdate(): void {
    if (!this.isConnected) {
      return;
    }

    const active = this.resolveActive(this.tabChildren());

    if (this.value !== (active?.id ?? '')) {
      this.value = active?.id ?? '';
    }
  }

  protected override updated(): void {
    // An update queued before disconnection still runs after it, and writing relationships from
    // there would undo the release below.
    if (!this.isConnected) {
      return;
    }

    const pairing = this.pairing();
    const active = this.resolveActive(pairing.tabs);

    this.release(
      this.ownedTabs.filter((tab) => !pairing.tabs.includes(tab)),
      this.ownedPanels.filter((panel) => !pairing.panels.includes(panel)),
    );
    this.syncTabs(pairing, active);
    this.syncPanels(pairing, active);
    this.observeGeometry(pairing.tabs);
    void Promise.allSettled(pairing.tabs.map((tab) => tab.updateComplete)).then(() => {
      if (!this.isConnected) {
        return;
      }

      this.scrollTabIntoView(this.resolveActive(this.tabChildren()));
      this.updateOverflow();
    });
    this.ownedTabs = pairing.tabs;
    this.ownedPanels = pairing.panels;
  }

  private tabChildren(): MndwTab[] {
    return [...this.children].filter((child): child is MndwTab => child.localName === MNDW_TAB_TAG);
  }

  private pairing(): Pairing {
    const tabs = this.tabChildren();
    const panels = [...this.children].filter((child): child is MndwTabPanel => child.localName === MNDW_TAB_PANEL_TAG);
    const panelOf = new Map<MndwTab, MndwTabPanel>();
    const claimed = new Set<MndwTabPanel>();

    for (const tab of tabs) {
      if (tab.id === '') {
        continue;
      }

      const panel = panels.find((candidate) => candidate.for === tab.id && !claimed.has(candidate));

      if (panel) {
        claimed.add(panel);
        panelOf.set(tab, panel);
      }
    }

    return {tabs, panels, panelOf};
  }

  /** A tab with no `id` cannot be referenced or selected, so it is inert rather than invisible. */
  private isSelectable(tab: MndwTab): boolean {
    return tab.id !== '' && !tab.disabled;
  }

  private resolveActive(tabs: MndwTab[]): MndwTab | null {
    const named = tabs.find((tab) => tab.id === this.value && this.isSelectable(tab));

    return named ?? tabs.find((tab) => this.isSelectable(tab)) ?? null;
  }

  private syncTabs(pairing: Pairing, active: MndwTab | null): void {
    for (const tab of pairing.tabs) {
      const panel = pairing.panelOf.get(tab);
      const selectable = this.isSelectable(tab);

      tab.setAttribute('slot', 'tab');
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(tab === active));
      tab.setAttribute('aria-disabled', String(!selectable));
      tab.setAttribute('tabindex', tab === active ? '0' : '-1');

      if (panel) {
        tab.setAttribute('aria-controls', panel.id);
      } else {
        tab.removeAttribute('aria-controls');
      }

      if (tab.id === '' && !this.warnedTabs.has(tab)) {
        this.warnedTabs.add(tab);
        console.warn(`<${MNDW_TAB_TAG}> needs an id for its panel to reference; this one is inert.`);
      }
    }
  }

  private syncPanels(pairing: Pairing, active: MndwTab | null): void {
    const tabOf = new Map<MndwTabPanel, MndwTab>();

    for (const [tab, panel] of pairing.panelOf) {
      tabOf.set(panel, tab);
    }

    for (const panel of pairing.panels) {
      const tab = tabOf.get(panel);

      panel.setAttribute('role', 'tabpanel');

      panel.hidden = tab !== active;

      if (tab) {
        panel.setAttribute('aria-labelledby', tab.id);

        continue;
      }

      panel.removeAttribute('aria-labelledby');

      if (!this.warnedPanels.has(panel)) {
        this.warnedPanels.add(panel);
        console.warn(`<${MNDW_TAB_PANEL_TAG} for="${panel.for}"> matches no <${MNDW_TAB_TAG}> id; it stays hidden.`);
      }
    }
  }

  private release(tabs: readonly MndwTab[], panels: readonly MndwTabPanel[]): void {
    for (const tab of tabs) {
      for (const attribute of OWNED_TAB_ATTRIBUTES) {
        tab.removeAttribute(attribute);
      }
    }

    for (const panel of panels) {
      for (const attribute of OWNED_PANEL_ATTRIBUTES) {
        panel.removeAttribute(attribute);
      }
    }
  }

  private tablistElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector<HTMLElement>('[part=\'tablist\']') ?? null;
  }

  /**
   * The row's own width changes with the viewport and its content width with the tabs' labels, so both the row
   * and every tab are watched; a tab added or removed is caught by the group update that follows the mutation.
   */
  private observeGeometry(tabs: readonly MndwTab[]): void {
    const tablist = this.tablistElement();

    if (!tablist || typeof ResizeObserver !== 'function') {
      return;
    }

    this.resizeObserver ??= new ResizeObserver(this.updateOverflow);

    const wanted = new Set<Element>([tablist, ...tabs]);

    for (const element of this.observedGeometry) {
      if (!wanted.has(element)) {
        this.resizeObserver.unobserve(element);
        this.observedGeometry.delete(element);
      }
    }

    for (const element of wanted) {
      if (!this.observedGeometry.has(element)) {
        this.resizeObserver.observe(element);
        this.observedGeometry.add(element);
      }
    }
  }

  /**
   * Writes the edge state straight onto the shadow elements instead of into reactive state: a re-render
   * would run `updated`, which scrolls the selected tab back into view and would undo every manual scroll.
   */
  private readonly updateOverflow = (): void => {
    const tablist = this.tablistElement();
    const start = this.shadowRoot?.querySelector<HTMLElement>('.nav-start');
    const end = this.shadowRoot?.querySelector<HTMLElement>('.nav-end');

    if (!tablist || !start || !end) {
      return;
    }

    const cutAtStart = tablist.scrollLeft > EDGE_TOLERANCE;
    const cutAtEnd = tablist.scrollWidth - tablist.clientWidth - tablist.scrollLeft > EDGE_TOLERANCE;

    tablist.toggleAttribute('data-fade-start', cutAtStart);
    tablist.toggleAttribute('data-fade-end', cutAtEnd);

    start.hidden = !cutAtStart;
    end.hidden = !cutAtEnd;
  };

  private readonly keepFocus = (event: Event): void => {
    event.preventDefault();
  };

  private readonly scrollBackward = (): void => {
    this.scrollByPage(-1);
  };

  private readonly scrollForward = (): void => {
    this.scrollByPage(1);
  };

  private scrollByPage(direction: -1 | 1): void {
    const tablist = this.tablistElement();

    if (!tablist) {
      return;
    }

    const left = direction * Math.round(tablist.clientWidth * PAGE_RATIO);
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

    tablist.scrollBy({left, behavior: reduced ? 'auto' : 'smooth'});
    this.updateOverflow();
  }

  /**
   * A vertical wheel moves the row sideways while it can move that way, and otherwise is left alone so the page
   * scrolls: the row is never a scroll trap. Horizontal and zoom gestures keep their native behavior.
   */
  private readonly onWheel = (event: WheelEvent): void => {
    const tablist = this.tablistElement();

    if (!tablist || event.ctrlKey || event.deltaY === 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
      return;
    }

    const room = tablist.scrollWidth - tablist.clientWidth;
    const goingForward = event.deltaY > 0;
    const blocked = goingForward ? room - tablist.scrollLeft <= EDGE_TOLERANCE : tablist.scrollLeft <= EDGE_TOLERANCE;

    if (room <= EDGE_TOLERANCE || blocked) {
      return;
    }

    const unit = event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? tablist.clientWidth : 1;

    event.preventDefault();

    tablist.scrollLeft += event.deltaY * unit;

    this.updateOverflow();
  };

  private scrollTabIntoView(tab: MndwTab | null): void {
    if (!tab) {
      return;
    }

    const tablist = this.tablistElement();

    if (!tablist) {
      return;
    }

    // Keep the tab clear of the fade and the scroll button that sit over each cut edge. At the first or last tab
    // the browser clamps the scroll to the real end, where no fade is shown.
    const inset = Number.parseFloat(getComputedStyle(tablist).scrollPaddingLeft) || 0;
    const listRect = tablist.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    const visibleLeft = listRect.left + tablist.clientLeft + inset;
    const visibleRight = listRect.left + tablist.clientLeft + tablist.clientWidth - inset;

    // Adjust only horizontal scroll; calling scrollIntoView can move the page vertically.
    if (tabRect.left < visibleLeft) {
      tablist.scrollLeft += tabRect.left - visibleLeft;
    } else if (tabRect.right > visibleRight) {
      tablist.scrollLeft += tabRect.right - visibleRight;
    }
  }

  // No `slotchange` listener: the group reads its light-DOM children directly, so `childList` is
  // the real signal — and listening for slot changes would loop, since assigning `slot="tab"` is
  // itself a slot change.
  private readonly onMutations = (): void => {
    this.requestUpdate();
  };

  private readonly onClick = (event: Event): void => {
    const tab = this.tabFrom(event.target);

    if (!tab || !this.isSelectable(tab)) {
      return;
    }

    this.activate(tab);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const from = this.tabFrom(event.target);

    if (!from) {
      return;
    }

    const focusable = [...this.children]
      .filter((child): child is MndwTab => child.localName === MNDW_TAB_TAG)
      .filter((tab) => this.isSelectable(tab));

    if (focusable.length === 0) {
      return;
    }

    const next = this.nextTab(event.key, focusable, from);

    if (!next) {
      return;
    }

    event.preventDefault();
    this.activate(next);
  };

  private nextTab(key: string, focusable: MndwTab[], from: MndwTab): MndwTab | null {
    const current = focusable.indexOf(from);
    const last = focusable.length - 1;

    if (FORWARD_KEYS.includes(key)) {
      return focusable[current < 0 || current === last ? 0 : current + 1];
    }

    if (BACKWARD_KEYS.includes(key)) {
      return focusable[current <= 0 ? last : current - 1];
    }

    if (key === 'Home') {
      return focusable[0];
    }

    if (key === 'End') {
      return focusable[last];
    }

    return null;
  }

  private tabFrom(target: EventTarget | null): MndwTab | null {
    const tab = target instanceof Element ? target.closest<MndwTab>(MNDW_TAB_TAG) : null;

    return tab?.parentElement === this ? tab : null;
  }

  /** Automatic activation: moving the focus moves the selection, per the APG tabs pattern. */
  private activate(tab: MndwTab): void {
    const changed = this.value !== tab.id;

    this.value = tab.id;

    tab.focus({preventScroll: true});

    if (changed) {
      // Non-bubbling keeps a group from hearing tabs nested in its panels.
      this.dispatchEvent(new CustomEvent<MndwTabChangeDetail>(MNDW_TAB_CHANGE_EVENT, {detail: {value: this.value}}));
    }
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-tabs': MndwTabs;
  }
}
