/** @module @mndw/sdk */
export type {MndwPlugin, PluginInstance, PluginResizeSize} from './plugin.js';
export type {EventSelectOptions, EventSource, EventTopic, MndwEvent, PluginEventFacade} from './event-schema.js';
export {
  EVENT_CAPABILITY_PATTERN,
  EXEC_CAPABILITY_PATTERN,
  EXEC_LAUNCHER_NAMES,
  isPersistentRciCapability,
  PERSISTENT_RCI_CAPABILITIES,
} from './capabilities.js';
export type {PersistentRciCapability} from './capabilities.js';
export {PageRouteError} from './context.js';
export {RciResponseHelper} from '@rci-tools/core';
export type {PluginRciManager} from './rci.js';
export {InterfaceWriteError} from './interface-source.js';
export type {
  InterfaceApplyOptions,
  InterfaceApplyResult,
  InterfaceRefreshOptions,
  InterfaceReplies,
  InterfaceWriteFailure,
  PluginInterfaceSource,
} from './interface-source.js';
export {ClientActionError, ClientsReadError, ClientWriteError} from './client-source.js';
export type {
  Client,
  ClientAccess,
  ClientAccessLabel,
  ClientAccessOption,
  ClientAccessOptionsInput,
  ClientActionErrorCode,
  ClientApplyResult,
  ClientBandChoice,
  ClientChange,
  ClientChangeField,
  ClientIssue,
  ClientIssueCode,
  ClientLanNetwork,
  ClientLink,
  ClientNode,
  ClientPriorityLevel,
  ClientSchedule,
  ClientSegment,
  ClientSettings,
  ClientSpeedLimit,
  ClientSpeedLimitChange,
  ClientSpeedLimitRange,
  ClientsReadErrorCode,
  ClientsSnapshot,
  ClientsState,
  ClientUnconfirmed,
  ClientWifiNode,
  ClientWriteErrorCode,
  PluginClients,
  RememberedLink,
} from './client-source.js';
export {MwsReadError} from './mws-source.js';
export type {
  MwsController,
  MwsExtender,
  MwsNodeFirmware,
  MwsNodeLink,
  MwsNodeLoad,
  MwsNodePort,
  MwsReadErrorCode,
  MwsSnapshot,
  MwsState,
  MwsSupport,
  PluginMws,
} from './mws-source.js';
export {domainService} from './domain.js';
export type {PluginDomain} from './domain.js';
export {PolicyWriteError} from './policy-source.js';
export type {
  ConnectionPolicy,
  HostPolicyBinding,
  PluginPolicies,
  PolicyApplyOptions,
  PolicyApplyResult,
  PolicyChange,
  PolicyChangeField,
  PolicyChoice,
  PolicyIssue,
  PolicyIssueCode,
  PolicyMember,
  PolicyReadIssue,
  PolicySection,
  PolicySnapshot,
  PolicyUnconfirmed,
  PolicyWriteErrorCode,
  SegmentPolicyBinding,
} from './policy-source.js';
export type {RciBackgroundProcess, RciQuery} from '@rci-tools/core';
export type {
  HostNavigation,
  HostTarget,
  LeaveCheck,
  LeaveGuard,
  PageNavigation,
  PagePluginContext,
  PageRoute,
  PageRouteErrorCode,
  PluginContext,
  WidgetPluginContext,
} from './context.js';
export type {DeviceInfo, DeviceInfoData, DeviceUsb, Switchport, Switchports} from './context.js';
export {classifyTileSize, TILE_SIZE_BREAKPOINTS_REM} from './tile.js';
export type {
  TileAction,
  TileActionEvent,
  TileGridSize,
  TileHeightClass,
  TileLayout,
  TileSize,
  TileWidthClass,
  WidgetTile,
} from './tile.js';
export type {PageAction, PageActionEvent, PageHeaderPlacement, PluginPage} from './page.js';
export type {PluginI18n} from './i18n.js';
export type {Translator} from './translator.js';
export {PluginStorageError, pluginStorageLimits} from './storage.js';
export type {PluginStorage, PluginStorageErrorCode} from './storage.js';
export type {Ticker, TickerTick} from './ticker.js';
export type {PluginTimers, RefreshLoop, RefreshLoopOptions} from './timers.js';
export type {PluginToastHandle, PluginToastOptions, PluginToasts} from './toast.js';
export type {LoadState} from './load-state.js';
export type {MaybeAsync} from './maybe-async.js';
export type {
  OverlayAnchor,
  OverlayCloseEvent,
  OverlayCloseReason,
  OverlayConfirmOptions,
  OverlayKind,
  OverlayLayer,
  OverlayLayerOptions,
  OverlayMount,
  OverlayOpenOptions,
  OverlayPlacement,
  OverlayService,
  OverlaySession,
} from './overlay.js';
export {
  BackendBadGateway,
  BackendBlocked,
  BackendDisabled,
  BackendError,
  BackendIncompatible,
  BackendMaintenance,
  BackendNotApproved,
  BackendSocketCloseCode,
  backendSocketCloseError,
  BackendStarting,
  BackendStatusQueryError,
  BackendTransportMismatch,
  BackendUnavailable,
  BackendUnknownId,
  isBackendMaintenanceClose,
} from './backend-errors.js';
export type {BackendBlocker, BackendErrorCode} from './backend-errors.js';
export type {
  BackendApprovalStatus,
  BackendCallOptions,
  BackendClient,
  BackendFetchOptions,
  BackendSocketOptions,
  BackendStatus,
  BackendStatusOptions,
  BackendStatusState,
} from './backend-client.js';
/**
 * The COMPILED DEFAULT palette. Correct for build-time use and for code with no
 * plugin context, but it does not reflect a device palette override — inside a
 * plugin, use `context.appearance.palette` instead.
 */
export {MNDW_SCALE, MNDW_TOKENS} from './tokens.js';
export type {MndwThemeName} from './tokens.js';
export {HistoryError} from './history-client.js';
export type {
  HistoryClock,
  HistoryCounterBuckets,
  HistoryCounterResult,
  HistoryErrorCode,
  HistoryEventRecord,
  HistoryEventsOptions,
  HistoryEventsResult,
  HistoryGaugeBuckets,
  HistoryGaugeResult,
  HistoryQueryOptions,
  HistoryQueryResult,
  HistoryStep,
  HistoryStoreStatus,
  PluginHistory,
} from './history-client.js';
export {historyStatus, isKnownTelemetryUnit, KNOWN_TELEMETRY_UNITS, TelemetryError} from './telemetry-client.js';
export type {
  HistoryStatus,
  KnownTelemetryUnit,
  PluginTelemetry,
  ProjectedBand,
  ProjectedBandPoint,
  ProjectedChartColor,
  ProjectedPoint,
  ProjectedSegment,
  ProjectedSeries,
  ProjectedSnapshot,
  ProjectedValueDomain,
  ProjectRange,
  TelemetryClient,
  TelemetryClock,
  TelemetryClockState,
  TelemetryGathering,
  TelemetryUnit,
} from './telemetry-client.js';
export type {PaletteTokenMap, ThemeName, TokenName} from './palette.js';
export {SDK_VERSION} from './version.js';
