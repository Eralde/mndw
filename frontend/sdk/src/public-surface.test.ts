import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';
import {MNDW_SCALE, type OverlayOpenOptions} from './index.js';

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
  'DeviceInfo',
  'DeviceInfoData',
  'DeviceUsb',
  'EventSelectOptions',
  'EventSource',
  'EventTopic',
  'HostNavigation',
  'HostTarget',
  'HistoryStatus',
  'KnownTelemetryUnit',
  'LeaveCheck',
  'LeaveGuard',
  'LoadState',
  'MaybeAsync',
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
  'PageNavigation',
  'PagePluginContext',
  'PageRoute',
  'PageRouteErrorCode',
  'PaletteTokenMap',
  'PersistentRciCapability',
  'PluginContext',
  'PluginEventFacade',
  'PluginI18n',
  'PluginInstance',
  'PluginTelemetry',
  'PluginRciManager',
  'PluginResizeSize',
  'PluginStorage',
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
  'TokenName',
  'Translator',
  'WidgetPluginContext',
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
  'EVENT_CAPABILITY_PATTERN',
  'EXEC_CAPABILITY_PATTERN',
  'EXEC_LAUNCHER_NAMES',
  'MNDW_SCALE',
  'MNDW_TOKENS',
  'PERSISTENT_RCI_CAPABILITIES',
  'KNOWN_TELEMETRY_UNITS',
  'RciResponseHelper',
  'PageRouteError',
  'SDK_VERSION',
  'TelemetryError',
  'historyStatus',
  'isBackendMaintenanceClose',
  'isKnownTelemetryUnit',
  'isPersistentRciCapability',
];

const EXPECTED_SUBPATHS = [
  '.',
  './angular',
  './bind-locale',
  './manifest.schema.json',
  './internal/timers',
  './rrd',
  './svelte',
  './testing',
  './testing/vitest-project',
  './tokens',
  './tokens.css',
  './vue',
];

const EXPECTED_PUBLISHED_SUBPATHS = EXPECTED_SUBPATHS.filter((subpath) => subpath !== './internal/timers');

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
    const indexPath = fileURLToPath(new URL('./index.ts', import.meta.url));
    const program = ts.createProgram([indexPath], {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
    });
    const sourceFile = program.getSourceFile(indexPath);

    expect(sourceFile).toBeDefined();

    if (!sourceFile) {
      throw new Error(`Could not load SDK entry point: ${indexPath}`);
    }

    const moduleSymbol = program.getTypeChecker().getSymbolAtLocation(sourceFile);

    expect(moduleSymbol).toBeDefined();

    if (!moduleSymbol) {
      throw new Error(`Could not find SDK entry point module symbol: ${indexPath}`);
    }

    const exports = program
      .getTypeChecker()
      .getExportsOfModule(moduleSymbol)
      .map((symbol) => symbol.getName())
      .sort();

    expect(exports).toEqual([...EXPECTED_RUNTIME_EXPORTS, ...EXPECTED_TYPE_EXPORTS].sort());
  }, 15_000);

  it('exports exactly the public runtime values', async () => {
    const runtime = await import('./index.js');

    expect(Object.keys(runtime).sort()).toEqual([...EXPECTED_RUNTIME_EXPORTS].sort());
  });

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
