import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {describe, expect, expectTypeOf, it} from 'vitest';
import {
  ClientWriteError,
  MNDW_SCALE,
  MwsReadError,
  type OverlayOpenOptions,
  type PluginClients,
  type PluginContext,
  type PluginMws,
  type PluginPolicies,
  PolicyWriteError,
  domainService,
} from './index.js';

const EXPECTED_TYPE_EXPORTS = [
  'BackendApprovalStatus',
  'BackendBlocker',
  'BackendClient',
  'BackendCallOptions',
  'BackendErrorCode',
  'BackendFetchOptions',
  'BackendSocketOptions',
  'BackendStatus',
  'BackendStatusOptions',
  'BackendStatusState',
  'Client',
  'ClientAccess',
  'ClientAccessLabel',
  'ClientAccessOption',
  'ClientAccessOptionsInput',
  'ClientActionErrorCode',
  'ClientApplyResult',
  'ClientBandChoice',
  'ClientChange',
  'ClientChangeField',
  'ClientIssue',
  'ClientIssueCode',
  'ClientLanNetwork',
  'ClientLink',
  'ClientNode',
  'ClientPriorityLevel',
  'ClientSchedule',
  'ClientSegment',
  'ClientSettings',
  'ClientSpeedLimit',
  'ClientSpeedLimitChange',
  'ClientSpeedLimitRange',
  'ClientsReadErrorCode',
  'ClientsSnapshot',
  'ClientsState',
  'ClientUnconfirmed',
  'ClientWifiNode',
  'ClientWriteErrorCode',
  'DeviceInfo',
  'DeviceInfoData',
  'DeviceUsb',
  'ConnectionPolicy',
  'EventSelectOptions',
  'EventSource',
  'EventTopic',
  'HostNavigation',
  'HostTarget',
  'HistoryStatus',
  'HistoryClock',
  'HistoryCounterBuckets',
  'HistoryCounterResult',
  'HistoryErrorCode',
  'HistoryEventRecord',
  'HistoryEventsOptions',
  'HistoryEventsResult',
  'HistoryGaugeBuckets',
  'HistoryGaugeResult',
  'HistoryQueryOptions',
  'HistoryQueryResult',
  'HistoryStep',
  'HistoryStoreStatus',
  'PluginHistory',
  'InterfaceApplyOptions',
  'InterfaceApplyResult',
  'InterfaceRefreshOptions',
  'InterfaceReplies',
  'InterfaceWriteFailure',
  'KnownTelemetryUnit',
  'LeaveCheck',
  'LeaveGuard',
  'LoadState',
  'MaybeAsync',
  'MwsController',
  'MwsExtender',
  'MwsNodeFirmware',
  'MwsNodeLink',
  'MwsNodeLoad',
  'MwsNodePort',
  'MwsReadErrorCode',
  'MwsSnapshot',
  'MwsState',
  'MwsSupport',
  'MndwEvent',
  'MndwPlugin',
  'MndwThemeName',
  'OverlayAnchor',
  'OverlayCloseEvent',
  'OverlayCloseReason',
  'OverlayConfirmOptions',
  'OverlayKind',
  'OverlayLayer',
  'OverlayLayerOptions',
  'OverlayMount',
  'OverlayOpenOptions',
  'OverlayPlacement',
  'OverlayService',
  'OverlaySession',
  'PageAction',
  'PageActionEvent',
  'PageHeaderPlacement',
  'PageNavigation',
  'PagePluginContext',
  'PageRoute',
  'PageRouteErrorCode',
  'PaletteTokenMap',
  'PolicyApplyOptions',
  'PolicyApplyResult',
  'PolicyChange',
  'PolicyChangeField',
  'PolicyChoice',
  'PolicyIssue',
  'PolicyIssueCode',
  'PolicyMember',
  'PolicyReadIssue',
  'PolicySection',
  'PolicySnapshot',
  'PolicyUnconfirmed',
  'PolicyWriteErrorCode',
  'PersistentRciCapability',
  'PluginContext',
  'PluginDomain',
  'PluginEventFacade',
  'PluginI18n',
  'PluginClients',
  'PluginMws',
  'PluginInstance',
  'PluginInterfaceSource',
  'PluginPage',
  'PluginPolicies',
  'PluginTelemetry',
  'PluginRciManager',
  'PluginResizeSize',
  'PluginStorage',
  'PluginStorageErrorCode',
  'PluginTimers',
  'PluginToastHandle',
  'PluginToastOptions',
  'PluginToasts',
  'ProjectRange',
  'ProjectedBand',
  'ProjectedBandPoint',
  'ProjectedChartColor',
  'ProjectedPoint',
  'ProjectedSegment',
  'ProjectedSeries',
  'ProjectedSnapshot',
  'ProjectedValueDomain',
  'RefreshLoop',
  'RefreshLoopOptions',
  'RciBackgroundProcess',
  'RciQuery',
  'RememberedLink',
  'SegmentPolicyBinding',
  'HostPolicyBinding',
  'Switchport',
  'Switchports',
  'TelemetryClient',
  'TelemetryGathering',
  'TelemetryClock',
  'TelemetryClockState',
  'TelemetryUnit',
  'ThemeName',
  'Ticker',
  'TickerTick',
  'TileAction',
  'TileActionEvent',
  'TileGridSize',
  'TileHeightClass',
  'TileLayout',
  'TileSize',
  'TileWidthClass',
  'TokenName',
  'Translator',
  'WidgetPluginContext',
  'WidgetTile',
];

const EXPECTED_RUNTIME_EXPORTS = [
  'BackendError',
  'BackendSocketCloseCode',
  'backendSocketCloseError',
  'BackendBadGateway',
  'BackendBlocked',
  'BackendDisabled',
  'BackendIncompatible',
  'BackendMaintenance',
  'BackendNotApproved',
  'BackendStarting',
  'BackendStatusQueryError',
  'BackendTransportMismatch',
  'BackendUnavailable',
  'BackendUnknownId',
  'ClientActionError',
  'ClientsReadError',
  'ClientWriteError',
  'EVENT_CAPABILITY_PATTERN',
  'EXEC_CAPABILITY_PATTERN',
  'EXEC_LAUNCHER_NAMES',
  'HistoryError',
  'InterfaceWriteError',
  'MNDW_SCALE',
  'MNDW_TOKENS',
  'MwsReadError',
  'PERSISTENT_RCI_CAPABILITIES',
  'KNOWN_TELEMETRY_UNITS',
  'RciResponseHelper',
  'PageRouteError',
  'PluginStorageError',
  'PolicyWriteError',
  'SDK_VERSION',
  'TILE_SIZE_BREAKPOINTS_REM',
  'TelemetryError',
  'classifyTileSize',
  'domainService',
  'historyStatus',
  'isBackendMaintenanceClose',
  'isKnownTelemetryUnit',
  'isPersistentRciCapability',
  'pluginStorageLimits',
];

const EXPECTED_SUBPATHS = [
  '.',
  './angular',
  './bind-locale',
  './interfaces',
  './manifest.schema.json',
  './internal/policy-rules',
  './internal/timers',
  './rrd',
  './svelte',
  './testing',
  './testing/vitest-project',
  './tokens',
  './tokens.css',
  './vue',
];

const EXPECTED_PUBLISHED_SUBPATHS = EXPECTED_SUBPATHS.filter((subpath) =>
  subpath !== './internal/policy-rules' && subpath !== './internal/timers'
);

const programOf = (entry: string): ts.Program => {
  return ts.createProgram(
    [entry],
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
    },
  );
};

const exportsOf = (program: ts.Program): string[] => {
  const entry = program.getRootFileNames()[0] ?? '';
  const sourceFile = program.getSourceFile(entry);

  if (!sourceFile) {
    throw new Error(`Could not load SDK entry point: ${entry}`);
  }

  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);

  if (!moduleSymbol) {
    throw new Error(`Could not find SDK entry point module symbol: ${entry}`);
  }

  return checker
    .getExportsOfModule(moduleSymbol)
    .map((symbol) => symbol.getName())
    .sort();
};

describe('plugin-facing backend error imports', () => {
  it('keeps plugin-facing backend errors free of Zod and the backend client', () => {
    const errorsPath = fileURLToPath(new URL('./backend-errors.ts', import.meta.url));
    const source = readFileSync(errorsPath, 'utf8');

    expect(source).not.toMatch(/from\s+['"]zod['"]/);
    expect(source).not.toMatch(/from\s+['"]\.\/backend-client(?:\.js)?['"]/);
  });
});

describe('SDK public surface', () => {
  it('accepts alertdialog as a public overlay role', () => {
    const options: OverlayOpenOptions = {
      kind: 'modal',
      role: 'alertdialog',
      mount: () => undefined,
    };

    expect(options.role).toBe('alertdialog');
  });

  // Builds a TypeScript program over the whole SDK; it took up to 2.5 s on a loaded CI runner, half the 5 s
  // default, so allow 15 s.
  it('exports exactly the public types and values', () => {
    expect(exportsOf(programOf(fileURLToPath(new URL('./index.ts', import.meta.url))))).toEqual(
      [...EXPECTED_RUNTIME_EXPORTS, ...EXPECTED_TYPE_EXPORTS].sort(),
    );
  }, 15_000);

  // A plugin that does not import `@mndw/sdk/interfaces` must not load `@rci-tools/interfaces`: nothing the root
  // entry imports, types included, may lead into it.
  it('keeps the root entry free of @rci-tools/interfaces', () => {
    const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
    const reached = programOf(entry)
      .getSourceFiles()
      .map((file) => file.fileName);

    expect(reached.filter((name) => name.includes('@rci-tools/interfaces'))).toEqual([]);
  }, 15_000);

  it('exports exactly the interfaces subpath helper and its two types', async () => {
    const entry = fileURLToPath(new URL('./interfaces/index.ts', import.meta.url));

    expect(exportsOf(programOf(entry))).toEqual(['CreateInterfacesOptions', 'PluginInterfaces', 'createInterfaces']);
    expect(Object.keys(await import('./interfaces/index.js'))).toEqual(['createInterfaces']);
  }, 15_000);

  it('exports exactly the public runtime values', async () => {
    const runtime = await import('./index.js');

    expect(Object.keys(runtime).sort()).toEqual([...EXPECTED_RUNTIME_EXPORTS].sort());
  });

  // Loading framework SDK subpaths cold can exceed 5 s; allow 15 s on loaded CI runners.
  it('exports tile size helpers from their framework subpaths', () => {
    expect(exportsOf(programOf(fileURLToPath(new URL('./svelte/index.ts', import.meta.url))))).toContain(
      'createTileSize',
    );
    expect(exportsOf(programOf(fileURLToPath(new URL('./vue/index.ts', import.meta.url))))).toContain('useTileSize');
    expect(exportsOf(programOf(fileURLToPath(new URL('./angular/index.ts', import.meta.url))))).toContain(
      'createTileSizeSignal',
    );
  }, 15_000);

  it('exposes the typography roles in MNDW_SCALE', () => {
    expect(MNDW_SCALE.type.body).toEqual({size: '0.875rem', lineHeight: '1.25rem', weight: '400'});
    expect(MNDW_SCALE).not.toHaveProperty('text');
    expect(MNDW_SCALE).not.toHaveProperty('leading');
  });

  it('exposes exactly the public subpaths', () => {
    const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
    const packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as {
      exports: Record<string, unknown>;
      publishConfig: {exports: Record<string, unknown>};
    };

    expect(Object.keys(packageJson.exports).sort()).toEqual([...EXPECTED_SUBPATHS].sort());
    expect(Object.keys(packageJson.publishConfig.exports).sort()).toEqual([...EXPECTED_PUBLISHED_SUBPATHS].sort());
    expect(packageJson.publishConfig.exports).not.toHaveProperty('./internal/timers');
  });
});

describe('policy domain public surface', () => {
  it('returns a device domain service only when the running host provides it', () => {
    const service = {} as PluginPolicies;

    expect(domainService({device: {}} as unknown as PluginContext, 'policies')).toBeUndefined();
    expect(domainService({device: {domain: {}}} as unknown as PluginContext, 'policies')).toBeUndefined();
    expect(domainService({device: {domain: {policies: service}}} as unknown as PluginContext, 'policies')).toBe(
      service,
    );
  });

  it('brands policy write errors', () => {
    const error = new PolicyWriteError('REFUSED', 'Policy write failed.', {created: {1: 'Policy1'}});

    expect(error).toBeInstanceOf(PolicyWriteError);
    expect(error).toMatchObject({name: 'PolicyWriteError', code: 'REFUSED', created: {1: 'Policy1'}});
    expect(Object.isFrozen(error.created)).toBe(true);
  });
});

describe('clients domain public surface', () => {
  it('returns a clients service only when the running host provides it', () => {
    const service = {} as PluginClients;

    expect(domainService({device: {}} as unknown as PluginContext, 'clients')).toBeUndefined();
    expect(domainService({device: {domain: {}}} as unknown as PluginContext, 'clients')).toBeUndefined();
    expect(domainService({device: {domain: {clients: service}}} as unknown as PluginContext, 'clients')).toBe(service);
  });

  it('freezes the details of a client write error', () => {
    const error = new ClientWriteError('REFUSED', 'Write failed.', {failures: [{change: 0, message: 'no'}]});

    expect(error).toBeInstanceOf(ClientWriteError);
    expect(error).toMatchObject({name: 'ClientWriteError', code: 'REFUSED', settings: null});
    expect(Object.isFrozen(error.failures)).toBe(true);
  });
});

describe('MWS domain public surface', () => {
  it('returns an MWS service only when the running host provides it', () => {
    const service = {} as PluginMws;

    expect(domainService({device: {}} as unknown as PluginContext, 'mws')).toBeUndefined();
    expect(domainService({device: {domain: {}}} as unknown as PluginContext, 'mws')).toBeUndefined();
    expect(domainService({device: {domain: {mws: service}}} as unknown as PluginContext, 'mws')).toBe(service);
  });

  it('keeps the public service read-only', () => {
    expectTypeOf<PluginMws>().toHaveProperty('refresh');
    expectTypeOf<PluginMws>().not.toHaveProperty('apply');
    expectTypeOf<PluginMws>().not.toHaveProperty('settings');
    expectTypeOf<PluginMws>().not.toHaveProperty('remove');
  });

  it('brands MWS read errors', () => {
    const error = new MwsReadError('UNSUPPORTED', 'MWS is unavailable.');

    expect(error).toBeInstanceOf(MwsReadError);
    expect(error).toMatchObject({name: 'MwsReadError', code: 'UNSUPPORTED'});
  });
});
