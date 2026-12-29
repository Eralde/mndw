import type {PluginRciManager} from './rci.js';
import type {PluginInterfaceSource} from './interface-source.js';
import type {PluginStorage} from './storage.js';
import type {OverlayService} from './overlay.js';
import type {BackendClient} from './backend-client.js';
import type {PaletteTokenMap} from './palette.js';
import type {MndwThemeName} from './tokens.js';
import type {Observable} from 'rxjs';
import type {PluginI18n} from './i18n.js';
import type {PluginHistory} from './history-client.js';
import type {PluginTelemetry} from './telemetry-client.js';
import type {PluginEventFacade} from './event-schema.js';
import type {PluginTimers} from './timers.js';
import type {PluginToasts} from './toast.js';
import type {MaybeAsync} from './maybe-async.js';
import type {PluginDomain} from './domain.js';
import type {WidgetTile} from './tile.js';
import type {PluginPage} from './page.js';
import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

export interface PageRoute {
  readonly childPath$: Observable<string>;
  navigate(
    childPath: string,
    options?: {
      replace?: boolean;
      scrollToTop?: boolean;
    },
  ): Promise<void>;
}

export type PageRouteErrorCode = 'INVALID_PATH' | 'COMPLETED' | 'NAVIGATION_FAILED';

export type HostTarget =
  | {readonly kind: 'dashboard'}
  | {readonly kind: 'packages'}
  | {readonly kind: 'settings'; readonly tab?: 'general' | 'diagnostics' | 'plugins' | 'self-update'}
  | {readonly kind: 'plugin-page'; readonly plugin: string; readonly path?: string};

export interface HostNavigation {
  href(target: HostTarget): string | undefined;
  navigate(target: HostTarget): boolean;
}

/** What the host passes to `canLeave` for one leave attempt. */
export interface LeaveCheck {
  /**
   * Aborted when the host drops this check: the user started another leave, the page was removed, or the session
   * ended. Close your own dialog and stop work for this check; the host ignores a late answer.
   */
  readonly signal: AbortSignal;
}

/** Registered with {@link PageNavigation.guard}. Give at least one of the two functions. */
export interface LeaveGuard {
  /**
   * Asked when the user tries to leave inside mndw: a menu item, a link, `navigation.navigate`, the browser's back
   * and forward buttons, or logout. `true` leaves; `false`, an Observable that completes without a value, or any
   * other value stays. Return a value, a Promise or an Observable, so the page may show its own dialog and save
   * before it answers. There is no timeout. An error shows the host's own "Leave / Stay" dialog.
   *
   * Not asked when the target is the same plugin page (its own child paths, query or hash).
   */
  canLeave?(check: LeaveCheck): MaybeAsync<boolean>;
  /**
   * Asked only when the browser tab closes or reloads, never for a leave inside mndw. Synchronous and free of side
   * effects: the browser shows its own prompt when any guard answers `false`. A throw counts as `true`.
   */
  canUnload?(): boolean;
}

/** Navigation of a page plugin: the host helpers plus the leave guard. Widgets get {@link HostNavigation} only. */
export interface PageNavigation extends HostNavigation {
  /**
   * Registers a leave guard and returns a function that removes it. The host removes it too when the context ends.
   * Guards are asked in registration order, one at a time, until one does not answer `true`. Throws a `TypeError`
   * when the guard has neither `canLeave` nor `canUnload`.
   *
   * `navigate()` returning `true` means the host accepted the request, not that the page has changed: a guard may
   * still keep the user on the page.
   */
  guard(guard: LeaveGuard): () => void;
}

export class PageRouteError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'PageRouteError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly code: PageRouteErrorCode;

  constructor(code: PageRouteErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);

    this.name = 'PageRouteError';
    this.code = code;
  }
}

export interface Switchport {
  /** Stable port key, e.g. "WAN", "LAN1". */
  readonly id: string;
  /** Physical label printed on the case, e.g. "0".."3". */
  readonly label: string;
  readonly index: number;
  /** Port medium, e.g. "ethernet". */
  readonly type: string;
  /** Port group, e.g. "WAN" or "LAN". */
  readonly group: string;
  readonly color: string;
  readonly interfaceId: string;
  /** The port is mounted upside down on the device body (the latch is on the other side); draw it flipped. From the device's port map. */
  readonly isReversed: boolean;
  /** A combo port: one port with an Ethernet socket and an SFP cage, Ethernet first. From the device's port map. */
  readonly isCombo: boolean;
  /** A combo port with the SFP cage first, then the Ethernet socket. From the device's port map. */
  readonly isComboInverted: boolean;
}

export interface Switchports {
  /** Ordered by `index`. */
  readonly list: readonly Switchport[];
  /** Physical rows of switchport labels for drawing the device body. */
  readonly layout: readonly (readonly string[])[];
  readonly hasPortStats: boolean;
}

export interface DeviceUsb {
  /** USB version per physical port, ordered by physical position. Empty when the device has no USB. */
  readonly ports: readonly ('usb2' | 'usb3')[];
}

/** Plain, serializable device data without context-bound helper methods. */
export interface DeviceInfoData {
  readonly deviceName: string;
  readonly vendor: string;
  readonly manufacturer: string;
  readonly model: string;
  readonly series: string;
  readonly region: string;
  readonly hwId: string;
  readonly hwVersion: string;
  readonly hwType?: string;
  /** show.version.title. */
  readonly firmwareVersion: string;
  /** show.version.release. */
  readonly firmwareRelease: string;
  /**
   * show.version.arch: CPU family as firmware reports it, not the mndw build target (a little-endian device can
   * report `mips`). Absent when host information was unavailable.
   */
  readonly architecture?: string;
  readonly features: readonly string[];
  readonly components: readonly string[];
  readonly switchports: Switchports;
  readonly usb: DeviceUsb;
}

/** Plugin-facing device data with helpers bound to one context snapshot. */
export interface DeviceInfo extends DeviceInfoData {
  hasFeature(name: string): boolean;
  hasComponent(name: string): boolean;
}

interface PluginContextBase {
  /**
   * Aborted with a standard `AbortError` DOMException when the host disposes this context
   * (widget removal, leaving a page, reload, or disable). Pass it to fetch, backend,
   * telemetry, or RCI calls that accept a signal; use it to stop plugin-owned retry and
   * polling loops. Check `signal.aborted` after every await in asynchronous `createInstance` work.
   */
  readonly signal: AbortSignal;
  /** Host navigation helpers for links and destinations outside the plugin. */
  readonly navigation: HostNavigation;
  /** Host telemetry client scoped to this plugin context. */
  readonly telemetry: PluginTelemetry;
  /**
   * The history that this plugin's backend recorded in the series its manifest declares (`history` in the manifest).
   * It reads only this plugin's own history. Always present; a plugin without `history` in its manifest gets
   * `HistoryError` with the code `NOT_FOUND` from every call.
   */
  readonly history: PluginHistory;
  /** Typed event facade; select$ reports missing manifest capabilities and takes an optional {replay: n} for history. */
  readonly events: PluginEventFacade;
  /** Storage scopes for this plugin. Any call can reject; see `PluginStorage`. */
  readonly storage: {
    /**
     * Stored in this browser: one set per dashboard tile, and one for the plugin's page. Use it for choices that
     * belong to one screen, such as visible columns. Removing the dashboard tile clears this tile's data; leaving
     * the dashboard or a plugin page keeps it. Deleting the plugin clears it in this browser unless the operator
     * keeps the plugin's data; updates keep it. Other browsers have their own copy. A call can reject with the
     * browser's own error when the browser's space is full or its storage is turned off.
     */
    readonly instance: PluginStorage;
    /**
     * Stored on the device: one set per plugin, the same in every browser and for everyone who signs in. The limits
     * are in `pluginStorageLimits` (64 KiB per plugin). It survives updates and switching the plugin off; deleting
     * the plugin with its data removes it. The last write of a key wins, so read again right before you write and
     * change only what the person changed. Plugin backends cannot read it. It is not part of any backup. A call
     * that fails rejects with a `PluginStorageError`; mndw shows the person a warning itself (once per plugin and
     * page visit, not for `INVALID`), so the plugin needs no second message.
     */
    readonly shared: PluginStorage;
  };
  /** Device information and router command interface for this plugin. */
  readonly device: {
    /** Snapshot of device details, including feature and component helpers. */
    readonly info: DeviceInfo;
    /** RCI manager for interacting with the router's command interface. */
    readonly rci: PluginRciManager;
    /**
     * The host's shared reads of interface state: raw device replies, `refresh()`, and `apply()` for writes. Build
     * typed entities from it with `createInterfaces` from `@mndw/sdk/interfaces`.
     */
    readonly interfaces: PluginInterfaceSource;
    /** Typed models of device settings, built by the host on RCI. */
    readonly domain: PluginDomain;
  };
  /** Translation API bound to the plugin's current locale. */
  readonly i18n: PluginI18n;
  /** Stable identifier for this mounted plugin instance. */
  readonly instanceId: string;
  /** Current theme and applied palette, including a device override when present. */
  readonly appearance: {
    /** Current host theme. This getter follows changes while the plugin is mounted. */
    readonly theme: MndwThemeName;
    /** Emits the current theme on subscribe and completes when the plugin unmounts. */
    readonly theme$: Observable<MndwThemeName>;
    /** Current applied palette, including a device override when present. */
    readonly palette: PaletteTokenMap;
    /** Emits the current palette on subscribe and completes when the plugin unmounts. */
    readonly palette$: Observable<PaletteTokenMap>;
  };
  /**
   * Typed backend client. Without a declared `backend`, methods reject (or `socket()` throws)
   * with `BACKEND_NOT_DECLARED`. Ids resolve locally from the daemon's descriptor snapshot.
   * See {@link BackendClient}.
   */
  readonly backend: BackendClient;
  /** Framework-agnostic top-layer UI (modal, drawer, popover, custom). */
  readonly overlay: OverlayService;
  /** Toast notifications scoped to this mounted plugin instance. */
  readonly toast: PluginToasts;
  /** Timers scoped to this plugin context and stopped when it ends. */
  readonly timers: PluginTimers;
}

export interface WidgetPluginContext extends PluginContextBase {
  /** Discriminator for a dashboard widget context. */
  readonly kind: 'widget';
  /** Widgets do not receive page navigation. */
  readonly pageRoute?: never;
  /** Widgets do not receive a page frame. */
  readonly page?: never;
  /** @deprecated Use `tile.setTitle`; this alias stays until a breaking release. */
  readonly setTileTitle: (title: string) => void;
  /** Controls the host-owned dashboard tile header. */
  readonly tile: WidgetTile;
}

export interface PagePluginContext extends PluginContextBase {
  /** Discriminator for a page plugin context. */
  readonly kind: 'page';
  /** Host navigation helpers, with the leave guard that only pages have. */
  readonly navigation: PageNavigation;
  /** Navigate within the plugin's page route. */
  readonly pageRoute: PageRoute;
  /** Controls the host-owned page frame. */
  readonly page: PluginPage;
  /** Page plugins do not receive a dashboard tile title setter. */
  readonly setTileTitle?: never;
  /** Page plugins do not receive a dashboard tile. */
  readonly tile?: never;
}

/** Compatibility alias for plugins that consume both widget and page contexts. */
export type PluginContext = WidgetPluginContext | PagePluginContext;
