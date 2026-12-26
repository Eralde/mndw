import type {
  OverlayCloseEvent,
  OverlayCloseReason,
  OverlayKind,
  OverlayLayer,
  OverlayLayerOptions,
  OverlayOpenOptions,
  OverlayPlacement,
  OverlayService,
  OverlaySession,
} from '@mndw/sdk';
import {type FocusTrap, composedContains, createFocusTrap, deepActiveElement, tabbableElements} from '@mndw/ui';
import {
  type ResolvedSizing,
  coercePlacement,
  computePopoverCoords,
  isMobileSheet,
  resolveSizing,
} from './overlay-position.js';
import {confirmHost} from './host-overlay.js';

/** Reasons the host applies internally; never assignable through public `close()`. */
type HostCloseReason = OverlayCloseReason;

/** Recommended guard against a plugin that never marks a `createLayer()` ready. */
const OPEN_TIMEOUT_MS = 10000;

type CleanupInput = (() => void | Promise<void>) | Promise<() => void | Promise<void>>;

interface BehaviorDefaults {
  placement: OverlayPlacement;
  closeOnEscape: boolean;
  closeOnOutsideClick: boolean;
  trapFocus: boolean;
  restoreFocus: boolean;
  lockScroll: boolean;
  backdrop: boolean;
}

function behaviorDefaults(kind: OverlayKind): BehaviorDefaults {
  switch (kind) {
    case 'modal':
      return {
        placement: 'center',
        closeOnEscape: true,
        closeOnOutsideClick: false,
        trapFocus: true,
        restoreFocus: true,
        lockScroll: true,
        backdrop: true,
      };
    case 'drawer':
      return {
        placement: 'right',
        closeOnEscape: true,
        closeOnOutsideClick: true,
        trapFocus: true,
        restoreFocus: true,
        lockScroll: true,
        backdrop: true,
      };
    case 'popover':
      return {
        placement: 'bottom-start',
        closeOnEscape: true,
        closeOnOutsideClick: true,
        trapFocus: false,
        restoreFocus: false,
        lockScroll: false,
        backdrop: false,
      };
    case 'custom':
      return {
        placement: 'center',
        closeOnEscape: false,
        closeOnOutsideClick: false,
        trapFocus: false,
        restoreFocus: false,
        lockScroll: false,
        backdrop: false,
      };
  }
}

export interface ShellConfig {
  title?: string;
  description?: string;
  role?: 'dialog' | 'alertdialog';
  showCloseButton: boolean;
}

/**
 * Non-generic projection of a layer used by the reactive store and renderer.
 * Keeps the store free of the `Result` type parameter (which is invariant on
 * {@link LayerController}) so layers from different plugins share one array.
 */
export interface OverlayLayerView {
  readonly id: number;
  readonly kind: OverlayKind;
  readonly instanceId: string;
  readonly hostElement: HTMLElement;
  readonly contentElement: HTMLElement;
  readonly anchorElement: HTMLElement | null;
  state: 'opening' | 'open' | 'closing' | 'closed';
  shell: ShellConfig | null;
  placement: OverlayPlacement;
  readonly mobileSheet: boolean;
  className: string | undefined;
  sizing: ResolvedSizing;
  position: {top: number; left: number} | null;
  readonly closeOnEscape: boolean;
  readonly closeOnOutsideClick: boolean;
  readonly trapFocus: boolean;
  readonly lockScroll: boolean;
  readonly backdrop: boolean;
  close(result?: unknown, reason?: 'api' | 'action'): void;
  closeWithReason(reason: OverlayCloseReason): void;
  reposition(): void;
}

export interface OverlayRuntime {
  readonly store: OverlayStore;
  allocateLayerId(): number;
  addLayer(layer: OverlayLayerView): void;
  removeLayer(layer: OverlayLayerView): void;
}

class LayerController<Result = unknown> implements OverlaySession<Result> {
  public readonly id: number;
  public readonly pluginName: string;
  public readonly instanceId: string;
  public readonly kind: OverlayKind;
  public readonly hostElement: HTMLElement;
  public readonly contentElement: HTMLElement;

  public state = $state<'opening' | 'open' | 'closing' | 'closed'>('opening');
  public shell = $state<ShellConfig | null>(null);
  public placement = $state<OverlayPlacement>('center');
  public readonly mobileSheet: boolean;
  public className = $state<string | undefined>(undefined);
  public sizing = $state<ResolvedSizing>({});
  public position = $state<{top: number; left: number} | null>(null);

  public readonly behavior: BehaviorDefaults;
  public readonly closeOnEscape: boolean;
  public readonly closeOnOutsideClick: boolean;
  public readonly trapFocus: boolean;
  public readonly restoreFocus: boolean;
  public readonly lockScroll: boolean;
  public readonly backdrop: boolean;

  public readonly closed: Promise<OverlayCloseEvent<Result>>;

  private readonly abortController = new AbortController();
  public anchorElement: HTMLElement | null;
  private cleanup: CleanupInput | null = null;
  private readonly onCloseListeners = new Set<(event: OverlayCloseEvent<Result>) => void>();
  private readonly previousFocus: HTMLElement | null;
  private closedResolve!: (event: OverlayCloseEvent<Result>) => void;
  private openTimeout: ReturnType<typeof setTimeout> | undefined;
  private focusTrap: FocusTrap | null = null;
  private repositionHandler: (() => void) | null = null;
  private anchorObserver: MutationObserver | null = null;
  private readonly runtime: OverlayRuntime;
  /** False until the first fresh (non-repeat) keydown after open; see {@link swallowHeldKeyRepeat}. */
  private keyboardArmed = false;

  constructor(
    runtime: OverlayRuntime,
    pluginName: string,
    instanceId: string,
    options: OverlayLayerOptions,
    shell: ShellConfig | null,
  ) {
    this.runtime = runtime;
    this.id = runtime.allocateLayerId();
    this.pluginName = pluginName;
    this.instanceId = instanceId;
    this.kind = options.kind;

    const defaults = behaviorDefaults(options.kind);

    this.behavior = defaults;
    this.closeOnEscape = options.closeOnEscape ?? defaults.closeOnEscape;
    this.closeOnOutsideClick = options.closeOnOutsideClick ?? defaults.closeOnOutsideClick;
    this.trapFocus = options.trapFocus ?? defaults.trapFocus;
    this.restoreFocus = options.restoreFocus ?? defaults.restoreFocus;
    this.lockScroll = options.lockScroll ?? defaults.lockScroll;
    this.backdrop = defaults.backdrop;

    this.shell = shell;
    this.placement = coercePlacement(options.kind, options.placement);
    this.mobileSheet = isMobileSheet(options.kind);
    this.className = options.className;
    this.sizing = resolveSizing(options.kind, options, this.mobileSheet);
    this.anchorElement = options.anchor?.element ?? null;

    this.hostElement = document.createElement('div');
    this.hostElement.className = 'mndw-overlay-layer';
    this.contentElement = document.createElement('div');
    this.contentElement.className = 'mndw-overlay-content';

    // For shellless layers, plugin content mounts straight into the layer root.
    // For shell-backed layers, OverlayShell inserts contentElement into its body.
    if (!shell) {
      this.hostElement.appendChild(this.contentElement);
    }

    if (this.trapFocus) {
      this.hostElement.addEventListener('keydown', this.swallowHeldKeyRepeat, true);
    }

    this.previousFocus = this.restoreFocus && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

    this.closed = new Promise((resolve) => {
      this.closedResolve = resolve;
    });

    this.openTimeout = setTimeout(
      () => {
        if (this.state === 'opening') {
          void this.closeInternal('mount-failed');
        }
      },
      OPEN_TIMEOUT_MS,
    );

    this.attachAnchorObservers();
  }

  public get isOpen(): boolean {
    return this.state === 'opening' || this.state === 'open';
  }

  public get signal(): AbortSignal {
    return this.abortController.signal;
  }

  public close(result?: Result, reason: 'api' | 'action' = 'api'): void {
    void this.closeInternal(reason, result);
  }

  /** Host-internal close with any reason (unmount, navigation, replaced, etc.). */
  public closeWithReason(reason: HostCloseReason, result?: Result): void {
    void this.closeInternal(reason, result);
  }

  public setCleanup(cleanup: CleanupInput): void {
    if (this.state === 'closed') {
      return;
    }

    this.cleanup = cleanup;
  }

  public markReady(): void {
    if (this.state !== 'opening') {
      return;
    }

    this.clearOpenTimeout();

    this.state = 'open';

    if (this.trapFocus) {
      // OverlayHost mounts the shell and plugin content during its render; wait a frame
      // so initial focus lands on real content rather than the empty layer root.
      requestAnimationFrame(() => this.activateFocusTrap());
    }
  }

  public update(
    options: Partial<{
      title: string;
      description: string;
      showCloseButton: boolean;
      placement: OverlayPlacement;
      anchor: {element: HTMLElement};
      className: string;
      width: number | string;
      height: number | string;
      maxWidth: number | string;
      maxHeight: number | string;
    }>,
  ): void {
    if (!this.isOpen) {
      return;
    }

    if (options.className !== undefined) {
      this.className = options.className;
    }

    if (options.placement !== undefined) {
      this.placement = coercePlacement(this.kind, options.placement);
    }

    // Shell-backed layers are never anchored; ignore anchor updates for them.
    if (options.anchor !== undefined && !this.shell) {
      this.anchorElement = options.anchor.element;

      this.attachAnchorObservers();
    }

    if (this.shell) {
      const next: ShellConfig = {...(this.shell ?? {showCloseButton: true})};

      if (options.title !== undefined) {
        next.title = options.title;
      }

      if (options.description !== undefined) {
        next.description = options.description;
      }

      if (options.showCloseButton !== undefined) {
        next.showCloseButton = options.showCloseButton;
      }

      this.shell = next;
    }

    if (
      options.width !== undefined || options.height !== undefined
      || options.maxWidth !== undefined || options.maxHeight !== undefined
    ) {
      this.sizing = resolveSizing(
        this.kind,
        {
          kind: this.kind,
          width: options.width,
          height: options.height,
          maxWidth: options.maxWidth,
          maxHeight: options.maxHeight,
        },
        this.mobileSheet,
      );
    }

    this.reposition();
  }

  public onClose(listener: (event: OverlayCloseEvent<Result>) => void): () => void {
    this.onCloseListeners.add(listener);

    return () => {
      this.onCloseListeners.delete(listener);
    };
  }

  public reposition(): void {
    if (this.kind !== 'popover' || !this.anchorElement) {
      return;
    }

    const rect = this.contentElement.getBoundingClientRect();

    // The host can render the positioner before plugin content has laid out.
    // Keep it hidden until a real size exists so an anchored popover cannot flash
    // at its preferred side before its final placement is known.
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }

    const coords = computePopoverCoords(
      {element: this.anchorElement},
      {width: rect.width, height: rect.height},
      this.placement,
    );

    this.placement = coords.placement;
    this.position = {top: coords.top, left: coords.left};
  }

  private attachAnchorObservers(): void {
    this.detachAnchorObservers();

    if (this.kind !== 'popover' || !this.anchorElement) {
      return;
    }

    const anchor = this.anchorElement;

    this.repositionHandler = () => {
      requestAnimationFrame(() => this.reposition());
    };

    window.addEventListener('scroll', this.repositionHandler, true);
    window.addEventListener('resize', this.repositionHandler);

    // Close the popover if its anchor leaves the document.
    this.anchorObserver = new MutationObserver(() => {
      if (!anchor.isConnected) {
        void this.closeInternal('anchor-lost');
      }
    });

    this.anchorObserver.observe(document.body, {childList: true, subtree: true});
  }

  private detachAnchorObservers(): void {
    if (this.repositionHandler) {
      window.removeEventListener('scroll', this.repositionHandler, true);
      window.removeEventListener('resize', this.repositionHandler);

      this.repositionHandler = null;
    }

    this.anchorObserver?.disconnect();

    this.anchorObserver = null;
  }

  private clearOpenTimeout(): void {
    if (this.openTimeout !== undefined) {
      clearTimeout(this.openTimeout);

      this.openTimeout = undefined;
    }
  }

  private async closeInternal(reason: HostCloseReason, result?: Result): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') {
      return;
    }

    this.state = 'closing';

    this.focusTrap?.deactivate();

    this.focusTrap = null;

    this.clearOpenTimeout();
    this.abortController.abort();
    this.detachAnchorObservers();
    this.closeAnchoredLayers();

    const cleanup = this.cleanup;

    if (cleanup) {
      try {
        const fn = cleanup instanceof Promise ? await cleanup : cleanup;

        await fn();
      } catch (err) {
        // Cleanup failure never rewrites the close reason.
        console.error(`[mndw] Overlay cleanup for "${this.pluginName}" failed:`, err);
      }
    }

    this.restoreFocusOnClose();
    this.runtime.removeLayer(this);

    this.state = 'closed';

    const event: OverlayCloseEvent<Result> = {reason, result};

    this.closedResolve(event);

    for (const listener of this.onCloseListeners) {
      try {
        listener(event);
      } catch (err) {
        console.error(`[mndw] Overlay onClose listener for "${this.pluginName}" failed:`, err);
      }
    }
  }

  /**
   * A popover anchored to a control in this layer is a separate layer that would close with `anchor-lost` once this
   * layer's DOM goes. Close it now, while its anchor is still attached, so it hands focus back into this layer first.
   */
  private closeAnchoredLayers(): void {
    for (const layer of [...this.runtime.store.layers]) {
      if (layer.id > this.id && layer.anchorElement && composedContains(this.hostElement, layer.anchorElement)) {
        layer.closeWithReason('anchor-lost');
      }
    }
  }

  private restoreFocusOnClose(): void {
    const target = this.kind === 'popover' ? this.anchorElement : this.restoreFocus ? this.previousFocus : null;

    if (target?.isConnected && this.focusWasLeftBehind()) {
      target.focus();
    }
  }

  /**
   * True when nothing else claimed focus: it is nowhere, on `body`, or still in this layer, so closing the layer is
   * what lost it. Focus the plugin or the user moved to another element on purpose is left alone. Focus in a layer
   * above that is closing too counts as left behind: when a whole stack closes, the lower layer must hand focus back
   * to the page before the upper one tries to use an opener that is about to disappear.
   */
  private focusWasLeftBehind(): boolean {
    const active = deepActiveElement();

    if (!active || active === document.body || composedContains(this.hostElement, active)) {
      return true;
    }

    return this.runtime.store.layers.some(
      (layer) => layer.id > this.id && layer.state === 'closing' && composedContains(layer.hostElement, active),
    );
  }

  /**
   * A key held down while this layer opened (Enter or Space on the control that opened it) keeps firing repeated
   * keydowns, and they would land on the layer's focused button and answer it before the user has seen it. A native
   * button clicks on every Enter repeat and on the keyup that ends a held Space. Until a fresh keydown arrives, repeats
   * are cancelled and stopped, which also stops the button from becoming active. Capture phase, so it covers the
   * shell, built-in dialogs and plugin content alike.
   */
  private readonly swallowHeldKeyRepeat = (event: KeyboardEvent): void => {
    if (this.keyboardArmed) {
      return;
    }

    if (event.repeat) {
      event.preventDefault();
      event.stopPropagation();

      return;
    }

    this.keyboardArmed = true;
  };

  private activateFocusTrap(): void {
    if (this.state !== 'open' || this.focusTrap || !this.hostElement.isConnected) {
      return;
    }

    this.focusTrap = createFocusTrap(
      this.hostElement,
      {
        // Start in plugin content; the shell's close button is only the fallback (Q1).
        initialFocus: () =>
          this.contentElement.querySelector<HTMLElement>('[data-overlay-initial-focus]')
            ?? tabbableElements(this.contentElement)[0]
            ?? null,
        // Restoration stays with restoreFocusOnClose(), which knows popover-anchor rules.
        restoreFocus: false,
        // Layers stacked above this one (popovers, selects) may own focus.
        allowFocus: (target) =>
          this.runtime.store.layers.some(
            (layer) => layer.id > this.id && composedContains(layer.hostElement, target),
          ),
      },
    );
  }
}

export class OverlayStore {
  public layers = $state<OverlayLayerView[]>([]);
}

export function createOverlayRuntime(): OverlayRuntime {
  const store = new OverlayStore();
  let nextLayerId = 1;

  return {
    store,
    allocateLayerId: () => nextLayerId++,
    removeLayer: (layer) => {
      const index = store.layers.indexOf(layer);

      if (index !== -1) {
        store.layers.splice(index, 1);
      }
    },
    addLayer: (layer) => {
      // Opening a modal supersedes earlier same-plugin popovers (reason 'replaced').
      if (layer.kind === 'modal') {
        for (const existing of [...store.layers]) {
          if (existing.instanceId === layer.instanceId && existing.kind === 'popover') {
            existing.closeWithReason('replaced');
          }
        }
      }

      store.layers.push(layer);
    },
  };
}

export interface PluginOverlayBundle {
  service: OverlayService;
  /** Host-internal teardown; closes this instance's overlays with the given reason. */
  dispose: (reason?: 'plugin-unmount' | 'host-navigation') => void;
}

/**
 * Creates the per-plugin-instance overlay service plus a host-internal `dispose`
 * hook. Plugins receive only `service`; the host runtime holds `dispose` and runs
 * it on unmount/navigation so those reasons never flow through plugin-facing APIs.
 */
export function createPluginOverlayService(
  pluginName: string,
  instanceId: string,
  runtime: OverlayRuntime,
): PluginOverlayBundle {
  let disposed = false;

  function assertLive(): void {
    if (disposed) {
      throw new Error(
        `[mndw] Overlay service for "${pluginName}" (${instanceId}) is disposed; `
          + 'the plugin instance was unmounted.',
      );
    }
  }

  // Topmost first: a layer opened from another layer's content must give focus back before that layer goes away.
  function instanceLayers(): OverlayLayerView[] {
    return runtime.store.layers.filter((layer) => layer.instanceId === instanceId).reverse();
  }

  const service: OverlayService = {
    createLayer<Result = unknown>(options: OverlayLayerOptions): OverlayLayer<Result> {
      assertLive();

      const layer = new LayerController<Result>(runtime, pluginName, instanceId, options, null);

      runtime.addLayer(layer);

      return layer;
    },
    open<Result = unknown>(options: OverlayOpenOptions<Result>): OverlaySession<Result> {
      assertLive();

      const {title, description, role, showCloseButton, mount, kind, ...rest} = options;
      const layer = new LayerController<Result>(
        runtime,
        pluginName,
        instanceId,
        {kind, ...rest},
        {title, description, role, showCloseButton: showCloseButton ?? true},
      );

      runtime.addLayer(layer);

      try {
        const result = mount(layer.contentElement, layer, layer.signal);

        if (result instanceof Promise) {
          result.then(() => layer.markReady()).catch((err: unknown) => {
            console.error(`[mndw] Overlay mount for "${pluginName}" failed:`, err);
            layer.closeWithReason('mount-failed');
          });
        } else {
          layer.markReady();
        }
      } catch (err) {
        console.error(`[mndw] Overlay mount for "${pluginName}" failed:`, err);
        layer.closeWithReason('mount-failed');
      }

      return layer;
    },
    closeAll(): void {
      for (const layer of instanceLayers()) {
        layer.close(undefined, 'api');
      }
    },
    confirm(options): Promise<boolean> {
      assertLive();

      return confirmHost(service, options);
    },
  };

  function dispose(reason: 'plugin-unmount' | 'host-navigation' = 'plugin-unmount'): void {
    if (disposed) {
      return;
    }

    disposed = true;

    for (const layer of instanceLayers()) {
      layer.closeWithReason(reason);
    }
  }

  return {service, dispose};
}
