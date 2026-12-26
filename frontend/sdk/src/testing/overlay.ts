import type {
  OverlayCloseEvent,
  OverlayCloseReason,
  OverlayConfirmOptions,
  OverlayLayer,
  OverlayLayerOptions,
  OverlayOpenOptions,
  OverlayService,
  OverlaySession,
} from '../overlay.js';

type HostCloseReason = Exclude<OverlayCloseReason, 'api' | 'action'>;
type CleanupInput = (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
type LayerUpdate = Parameters<OverlaySession['update']>[0] & Parameters<OverlayLayer['update']>[0];

/** The options of a layer as the plugin passed them (`mount` excluded), merged with later `update()` calls. */
export type TestOverlayLayerOptions =
  & OverlayLayerOptions
  & Partial<Pick<OverlayOpenOptions, 'title' | 'description' | 'role' | 'showCloseButton'>>;

export interface TestOverlayLayer<Result = unknown> extends OverlaySession<Result> {
  /** Recorded options; `title` and `description` follow `update()`. */
  readonly options: Readonly<TestOverlayLayerOptions>;
  /** Set once the layer closed. */
  readonly closeEvent: OverlayCloseEvent<Result> | undefined;
  /** What the `mount` callback of `open()` threw or rejected with; the layer is then closed as `mount-failed`. */
  readonly mountError: unknown;
  /**
   * Dismisses the layer the way the host does: no result, reason `escape` unless another host reason is given.
   * To close with a result call `close(result)` or `close(result, 'action')`.
   */
  cancel(reason?: HostCloseReason): void;
}

/**
 * One `overlay.confirm()` call. Without a preset answer it stays pending until the test calls `answer()`, or until
 * the `signal` aborts, or `closeAll()` or `dispose()` settles it with `false`. `answer()` after it settled does
 * nothing. An already-aborted signal settles the answer with `false` at once; the call is still recorded and the
 * preset still runs, although the host would show no dialog.
 */
export interface TestOverlayConfirm {
  readonly options: OverlayConfirmOptions;
  readonly settled: boolean;
  answer(confirmed: boolean): void;
}

export interface TestOverlayOptions {
  /** Answers every `confirm()` without a pending step. The call is still recorded in `confirms`. */
  confirm?: (options: OverlayConfirmOptions) => Promise<boolean>;
}

export interface TestOverlay extends OverlayService {
  /** Just the four `OverlayService` methods, as a plugin gets them in `ctx.overlay`. */
  readonly service: OverlayService;
  /** Every layer opened so far in order, closed ones included. */
  readonly layers: readonly TestOverlayLayer[];
  /** Layers in state `opening` or `open`, in the order they were opened. */
  readonly openLayers: readonly TestOverlayLayer[];
  /**
   * Every `confirm()` call in order. Confirms are not layers. A pending one settles with `false` on `closeAll()` and
   * on `dispose()` (so on `fixture.unmount()`), as the host resolves its confirm dialog when it is dismissed; a test
   * that awaits a confirm and never answers it waits until the test times out.
   */
  readonly confirms: readonly TestOverlayConfirm[];
  /**
   * The container in `document.body` that holds the layers' DOM; undefined until the first layer opens.
   * A layer's `hostElement` is removed from it when the layer closes.
   */
  readonly root: HTMLElement | undefined;
  /**
   * Closes every open layer as `plugin-unmount`, settles pending confirms with `false` and removes the container;
   * later `open()` calls throw like the host's.
   */
  dispose(): void;
}

class TestLayer<Result> implements TestOverlayLayer<Result> {
  public readonly hostElement: HTMLElement;
  public readonly contentElement: HTMLElement;
  public readonly closed: Promise<OverlayCloseEvent<Result>>;
  public state: 'opening' | 'open' | 'closing' | 'closed' = 'opening';
  public closeEvent: OverlayCloseEvent<Result> | undefined;
  public mountError: unknown;

  private current: TestOverlayLayerOptions;
  private readonly abortController = new AbortController();
  private readonly listeners = new Set<(event: OverlayCloseEvent<Result>) => void>();
  private readonly titleElement: HTMLElement | undefined;
  private readonly descriptionElement: HTMLElement | undefined;
  private cleanup: CleanupInput | undefined;
  private resolveClosed!: (event: OverlayCloseEvent<Result>) => void;

  constructor(
    parent: HTMLElement,
    options: TestOverlayLayerOptions,
    shell: boolean,
  ) {
    this.current = {...options};
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    this.hostElement = document.createElement('div');
    this.hostElement.dataset.mndwTestOverlayLayer = options.kind;
    this.contentElement = document.createElement('div');
    this.contentElement.dataset.mndwTestOverlayContent = '';

    if (shell) {
      this.hostElement.setAttribute('role', options.role ?? 'dialog');

      this.titleElement = document.createElement('h2');
      this.titleElement.dataset.mndwTestOverlayTitle = '';
      this.descriptionElement = document.createElement('p');
      this.descriptionElement.dataset.mndwTestOverlayDescription = '';

      this.hostElement.append(this.titleElement, this.descriptionElement);
    }

    this.hostElement.append(this.contentElement);
    this.renderShell();
    this.applyClassName();
    parent.append(this.hostElement);
  }

  public get options(): Readonly<TestOverlayLayerOptions> {
    return this.current;
  }

  public get isOpen(): boolean {
    return this.state === 'opening' || this.state === 'open';
  }

  public get signal(): AbortSignal {
    return this.abortController.signal;
  }

  public close(result?: Result, reason: 'api' | 'action' = 'api'): void {
    void this.closeWith(reason, result);
  }

  public cancel(reason: HostCloseReason = 'escape'): void {
    void this.closeWith(reason);
  }

  public setCleanup(cleanup: CleanupInput): void {
    if (this.state !== 'closed') {
      this.cleanup = cleanup;
    }
  }

  public markReady(): void {
    if (this.state === 'opening') {
      this.state = 'open';
    }
  }

  public update(options: LayerUpdate): void {
    if (!this.isOpen) {
      return;
    }

    const defined = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));

    this.current = {...this.current, ...defined};

    this.renderShell();
    this.applyClassName();
  }

  public onClose(listener: (event: OverlayCloseEvent<Result>) => void): () => void {
    this.listeners.add(listener);

    return (): void => {
      this.listeners.delete(listener);
    };
  }

  public failMount(error: unknown): void {
    this.mountError = error;

    console.error('[mndw test] Overlay mount failed:', error);
    void this.closeWith('mount-failed');
  }

  public closeAsHost(reason: HostCloseReason): void {
    void this.closeWith(reason);
  }

  private renderShell(): void {
    if (this.titleElement !== undefined) {
      this.titleElement.textContent = this.current.title ?? '';
      this.titleElement.hidden = this.current.title === undefined;
    }

    if (this.descriptionElement !== undefined) {
      this.descriptionElement.textContent = this.current.description ?? '';
      this.descriptionElement.hidden = this.current.description === undefined;
    }
  }

  private applyClassName(): void {
    this.hostElement.className = this.current.className ?? '';
  }

  private async closeWith(reason: OverlayCloseReason, result?: Result): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') {
      return;
    }

    this.state = 'closing';

    this.abortController.abort();

    const cleanup = this.cleanup;

    if (cleanup !== undefined) {
      try {
        const run = cleanup instanceof Promise ? await cleanup : cleanup;

        await run();
      } catch (error) {
        // Like the host: a failing cleanup never rewrites the close reason.
        console.error('[mndw test] Overlay cleanup failed:', error);
      }
    }

    this.hostElement.remove();

    this.state = 'closed';

    const event: OverlayCloseEvent<Result> = {reason, result};

    this.closeEvent = event;

    this.resolveClosed(event);

    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error('[mndw test] Overlay onClose listener failed:', error);
      }
    }
  }
}

/**
 * Overlay service for plugin tests that mounts layers into the test DOM, so a test can query their content and
 * click their buttons, and then close or cancel them. It follows the host's layer lifecycle (`opening` until
 * `markReady()`, abort and cleanup on close, close reasons) but has no stacking, focus handling or positioning.
 *
 * ```ts
 * const overlay = createTestOverlay();
 * overlay.open({kind: 'modal', title: 'Edit', mount: (target, layer) => { ... }});
 *
 * const layer = overlay.openLayers[0];
 *
 * layer.contentElement.querySelector('button')?.click(); // the plugin calls layer.close(result) itself
 * layer.close({saved: true}, 'action');                  // or the test closes it with a result
 * layer.cancel();                                         // or dismisses it like Escape
 * ```
 */
export function createTestOverlay(options: TestOverlayOptions = {}): TestOverlay {
  const layers: TestLayer<unknown>[] = [];
  const confirms: TestOverlayConfirm[] = [];
  let root: HTMLElement | undefined;
  let disposed = false;

  const assertLive = (): void => {
    if (disposed) {
      throw new Error('[mndw test] Overlay service is disposed; the plugin instance was unmounted.');
    }
  };
  const ensureRoot = (): HTMLElement => {
    if (root === undefined) {
      root = document.createElement('div');
      root.dataset.mndwTestOverlay = '';
    }

    // A test may clear document.body between steps.
    if (!root.isConnected) {
      document.body.append(root);
    }

    return root;
  };
  const create = <Result>(layerOptions: TestOverlayLayerOptions, shell: boolean): TestLayer<Result> => {
    const layer = new TestLayer<Result>(ensureRoot(), layerOptions, shell);

    layers.push(layer as TestLayer<unknown>);

    return layer;
  };

  const recordConfirm = (confirmOptions: OverlayConfirmOptions): Promise<boolean> => {
    let settled = false;
    let resolve!: (confirmed: boolean) => void;
    let reject!: (reason: unknown) => void;
    const answered = new Promise<boolean>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const entry: TestOverlayConfirm = {
      options: confirmOptions,
      get settled(): boolean {
        return settled;
      },
      answer: (confirmed): void => {
        if (!settled) {
          settled = true;

          resolve(confirmed);
        }
      },
    };

    confirms.push(entry);

    // Like the host: aborting the signal closes the dialog and settles the answer with `false`.
    if (confirmOptions.signal !== undefined) {
      const signal = confirmOptions.signal;
      const closeOnAbort = (): void => {
        entry.answer(false);
      };
      const release = (): void => {
        signal.removeEventListener('abort', closeOnAbort);
      };

      signal.addEventListener('abort', closeOnAbort, {once: true});

      // Settled by any path (answered or rejected), the confirm is over and the signal no longer needs the listener.
      void answered.then(release, release);

      if (signal.aborted) {
        entry.answer(false);
      }
    }

    if (options.confirm !== undefined) {
      const preset = options.confirm;

      // A preset that throws synchronously rejects, as a failing `confirm()` would.
      new Promise<boolean>((resolvePreset) => resolvePreset(preset(confirmOptions))).then(
        (confirmed) => entry.answer(confirmed),
        (error: unknown) => {
          if (!settled) {
            settled = true;

            reject(error);
          }
        },
      );
    }

    return answered;
  };
  // The host's confirm is a modal layer whose dismissal, for any reason, resolves `false`.
  const dismissPendingConfirms = (): void => {
    for (const entry of confirms) {
      entry.answer(false);
    }
  };

  const service: OverlayService = {
    createLayer: <Result = unknown>(layerOptions: OverlayLayerOptions): OverlayLayer<Result> => {
      assertLive();

      return create<Result>(layerOptions, false);
    },
    open: <Result = unknown>(openOptions: OverlayOpenOptions<Result>): OverlaySession<Result> => {
      assertLive();

      const {mount, ...recorded} = openOptions;
      const layer = create<Result>({...recorded, showCloseButton: recorded.showCloseButton ?? true}, true);

      try {
        const mounted = mount(layer.contentElement, layer, layer.signal);

        if (mounted instanceof Promise) {
          mounted.then(() => layer.markReady()).catch((error: unknown) => layer.failMount(error));
        } else {
          layer.markReady();
        }
      } catch (error) {
        layer.failMount(error);
      }

      return layer;
    },
    confirm: (confirmOptions: OverlayConfirmOptions): Promise<boolean> => {
      assertLive();

      return recordConfirm(confirmOptions);
    },
    closeAll: (): void => {
      for (const layer of layers) {
        if (layer.isOpen) {
          layer.close(undefined, 'api');
        }
      }

      dismissPendingConfirms();
    },
  };

  return {
    ...service,
    service: Object.freeze({...service}),
    get layers(): readonly TestOverlayLayer[] {
      return layers;
    },
    get openLayers(): readonly TestOverlayLayer[] {
      return layers.filter((layer) => layer.isOpen);
    },
    confirms,
    get root(): HTMLElement | undefined {
      return root;
    },
    dispose: (): void => {
      if (disposed) {
        return;
      }

      disposed = true;

      for (const layer of layers) {
        layer.closeAsHost('plugin-unmount');
      }

      dismissPendingConfirms();

      root?.remove();
    },
  };
}
