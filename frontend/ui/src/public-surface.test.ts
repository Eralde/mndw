// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';

const MODULE_URL = new URL(import.meta.url);
const PACKAGE_ROOT = MODULE_URL.protocol === 'file:'
  ? resolve(fileURLToPath(new URL('..', MODULE_URL)))
  : resolve(process.cwd());
const BUILD_CONFIG = resolve(PACKAGE_ROOT, 'tsconfig.build.json');
const INDEX_SOURCE = resolve(PACKAGE_ROOT, 'src/index.ts');

const EXPECTED_PUBLIC_EXPORTS = [
  'AnchorRect',
  'AttachedScrollbar',
  'AttachedReorder',
  'BadgeTone',
  'CellAlign',
  'CellContext',
  'CellKind',
  'CellProps',
  'CellRenderer',
  'Column',
  'ColumnBuilder',
  'ColumnDef',
  'DETAIL_COL_ID',
  'MNDW_ACCORDION_ITEM_TAG',
  'MNDW_ACCORDION_TAG',
  'MNDW_ACCORDION_TOGGLE_EVENT',
  'MNDW_BAR_CHART_TAG',
  'MNDW_BUTTON_TAG',
  'MNDW_CHECKBOX_TAG',
  'MNDW_COLUMN_MENU_TAG',
  'MNDW_COLUMN_VISIBILITY_CHANGE_EVENT',
  'MNDW_DROPZONE_TAG',
  'MNDW_EMPTY_STATE_TAG',
  'MNDW_ERROR_EVENT',
  'MNDW_FIELD_TAG',
  'MNDW_HEAT_STRIP_TAG',
  'MNDW_HELP_TAG',
  'MNDW_ICON_NAMES',
  'MNDW_ICON_TAG',
  'MNDW_INPUT_TAG',
  'MNDW_INPUT_TYPES',
  'MNDW_LINE_CHART_TAG',
  'MNDW_OPTION_TAG',
  'MNDW_PROGRESS_TAG',
  'MNDW_RADIO_GROUP_TAG',
  'MNDW_RADIO_TAG',
  'MNDW_ROW_ACTIVATE_EVENT',
  'MNDW_ROW_EXPAND_EVENT',
  'MNDW_ROW_REORDER_EVENT',
  'MNDW_SCROLL_AREA_TAG',
  'MNDW_SEGMENTED_TAG',
  'MNDW_SEGMENT_TAG',
  'MNDW_SELECTION_CHANGE_EVENT',
  'MNDW_SELECT_CLOSE_EVENT',
  'MNDW_SELECT_OPEN_EVENT',
  'MNDW_SELECT_PANEL_TAG',
  'MNDW_SELECT_TAG',
  'MNDW_SLIDER_TAG',
  'MNDW_SPINNER_TAG',
  'MNDW_SORT_CHANGE_EVENT',
  'MNDW_SPARKLINE_TAG',
  'MNDW_STATUS_NOTICE_TAG',
  'MNDW_STATUS_DOT_TAG',
  'MNDW_SWITCHPORT_TAG',
  'MNDW_SWITCH_TAG',
  'MNDW_TABLE_TAG',
  'MNDW_TABS_TAG',
  'MNDW_TAB_CHANGE_EVENT',
  'MNDW_TAB_PANEL_TAG',
  'MNDW_TAB_TAG',
  'MNDW_TEXTAREA_TAG',
  'MNDW_TOOLTIP_TAG',
  'MndwAccordion',
  'MndwAccordionChevron',
  'MndwAccordionItem',
  'MndwAccordionToggleDetail',
  'MndwBarChart',
  'MndwBarChartProps',
  'MndwBeforeChangeEvent',
  'MndwButton',
  'MndwButtonVariant',
  'MndwChartBand',
  'MndwChartBandPoint',
  'MndwChartColor',
  'MndwChartDomain',
  'MndwChartPoint',
  'MndwChartPresentationProps',
  'MndwChartSample',
  'MndwChartSegment',
  'MndwChartSeries',
  'MndwChartTimeFormatter',
  'MndwChartTooltipContent',
  'MndwChartTooltipContext',
  'MndwChartTooltipFormatter',
  'MndwChartTooltipSample',
  'MndwChartValueDomain',
  'MndwChartValueFormatter',
  'MndwCheckbox',
  'MndwColumnVisibilityChangeDetail',
  'MndwControlSize',
  'MndwDropzone',
  'MndwDropzoneSize',
  'MndwEmptyState',
  'MndwEmptyStateProps',
  'MndwErrorDetail',
  'MndwField',
  'MndwHeatStrip',
  'MndwHeatStripProps',
  'MndwHelp',
  'MndwIcon',
  'MndwIconName',
  'MndwIconSize',
  'MndwInput',
  'MndwInputType',
  'MndwLabelSource',
  'MndwLineChart',
  'MndwLineChartProps',
  'MndwOption',
  'MndwProgress',
  'MndwRadio',
  'MndwRadioGroup',
  'MndwRowActivateDetail',
  'MndwRowExpandDetail',
  'MndwRowReorderDetail',
  'MndwScrollArea',
  'MndwSegment',
  'MndwSegmented',
  'MndwSelect',
  'MndwSelectionChangeDetail',
  'MndwSlider',
  'MndwSpinner',
  'MndwSpinnerProps',
  'MndwSortChangeDetail',
  'MndwSparkline',
  'MndwSparklineProps',
  'MndwStatusNotice',
  'MndwStatusNoticeTone',
  'MndwStatusDot',
  'MndwStatusDotProps',
  'MndwStatusDotState',
  'MndwSwitch',
  'MndwSwitchport',
  'MndwSwitchportColor',
  'MndwSwitchportCombo',
  'MndwSwitchportMedium',
  'MndwSwitchportType',
  'MndwTab',
  'MndwTabChangeDetail',
  'MndwTabPanel',
  'MndwTable',
  'MndwTableLabels',
  'MndwTableProps',
  'MndwTabs',
  'MndwTextarea',
  'MndwTooltip',
  'MndwTooltipPlacement',
  'MndwUiDeps',
  'PinDescriptor',
  'PinState',
  'PositionSize',
  'RowKey',
  'ReorderAnnouncementKind',
  'ReorderLabels',
  'ReorderLabelValues',
  'ReorderMove',
  'ReorderOptions',
  'ReorderPosition',
  'ReorderPreview',
  'ReorderPreviewResult',
  'ScrollToRowOptions',
  'ScrollbarController',
  'ScrollbarOptions',
  'ScrollbarOverscroll',
  'SortState',
  'StringKeyOf',
  'TooltipCoords',
  'TooltipPlacement',
  'UiCloseReason',
  'UiLayer',
  'UiLayerOptions',
  'UiLayerPresentation',
  'UiOverlayProvider',
  'ViewportSize',
  'Violation',
  'attachScrollbar',
  'attachReorder',
  'column',
  'computeTooltipCoords',
  'defineMndwUi',
  'formatSpeed',
  'getMndwUiLocale',
  'getMndwUiText',
  'getSpeedUpperLimit',
  'mndwIconHref',
  'setMndwUiLocale',
  'subscribeMndwIconSprite',
  'subscribeMndwUiLocale',
].sort();

const EXPECTED_INTERNAL_EXPORTS = [
  'FocusTrap',
  'FocusTrapOptions',
  'LocaleController',
  'LocaleControllerOptions',
  'MNDW_LABEL_CHANGE_EVENT',
  'MNDW_OPTION_CHANGE_EVENT',
  'MNDW_RADIO_CHANGE_EVENT',
  'MNDW_SEGMENT_CHANGE_EVENT',
  'MOBILE_OVERLAY_MAX_WIDTH',
  'MndwColumnMenu',
  'MndwSelectPanel',
  'POPOVER_ANCHOR_GAP',
  'POPOVER_FLIP_ORDER',
  'PopoverCoords',
  'ResolvedSizing',
  'SELECT_ANCHOR_GAP',
  'SELECT_MOBILE_MAX_WIDTH',
  'SELECT_VIEWPORT_PADDING',
  'VIEWPORT_PADDING',
  'availablePopoverHeight',
  'coercePlacement',
  'composedContains',
  'computePopoverCoords',
  'createFocusTrap',
  'createGeneratedAttribute',
  'createLocalizedProperty',
  'deepActiveElement',
  'isMobileSheet',
  'resolveSizing',
  'selectPresentation',
  'tabbableElements',
].sort();

const EXPECTED_INTERNAL_RUNTIME_EXPORTS = [
  'LocaleController',
  'MNDW_LABEL_CHANGE_EVENT',
  'MNDW_OPTION_CHANGE_EVENT',
  'MNDW_RADIO_CHANGE_EVENT',
  'MNDW_SEGMENT_CHANGE_EVENT',
  'MOBILE_OVERLAY_MAX_WIDTH',
  'MndwColumnMenu',
  'MndwSelectPanel',
  'POPOVER_ANCHOR_GAP',
  'POPOVER_FLIP_ORDER',
  'SELECT_ANCHOR_GAP',
  'SELECT_MOBILE_MAX_WIDTH',
  'SELECT_VIEWPORT_PADDING',
  'VIEWPORT_PADDING',
  'availablePopoverHeight',
  'coercePlacement',
  'composedContains',
  'computePopoverCoords',
  'createFocusTrap',
  'createGeneratedAttribute',
  'createLocalizedProperty',
  'deepActiveElement',
  'isMobileSheet',
  'resolveSizing',
  'selectPresentation',
  'tabbableElements',
].sort();

const EXPECTED_WORKSPACE_SUBPATHS = [
  '.',
  './icons.svg',
  './styles.css',
  './test-geometry',
  './testing',
  './testing/setup',
];

const EXPECTED_PUBLISHED_SUBPATHS = EXPECTED_WORKSPACE_SUBPATHS.filter((subpath) => subpath !== './test-geometry');

const hasExportModifier = (node: ts.Node): boolean => {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;

  return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
};

const declarationName = (statement: ts.Statement): string | undefined => {
  if (ts.isVariableStatement(statement)) {
    const [declaration] = statement.declarationList.declarations;

    return declaration !== undefined && ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
  }

  if (
    ts.isInterfaceDeclaration(statement) || ts.isFunctionDeclaration(statement)
    || ts.isClassDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
    || ts.isEnumDeclaration(statement)
  ) {
    return statement.name?.text;
  }

  return undefined;
};

const exportedNames = (source: string): string[] => {
  const file = ts.createSourceFile('index.d.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names: string[] = [];

  for (const statement of file.statements) {
    if (
      ts.isExportDeclaration(statement) && statement.exportClause !== undefined
      && ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        names.push(element.name.text);
      }
    } else if (hasExportModifier(statement)) {
      const name = declarationName(statement);

      if (name !== undefined) {
        names.push(name);
      }
    }
  }

  return names.sort();
};

const publishedIndexDeclaration = (): string => {
  const config = ts.readConfigFile(BUILD_CONFIG, (path) => ts.sys.readFile(path));

  if (config.error !== undefined) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  }

  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    PACKAGE_ROOT,
    {declaration: true, emitDeclarationOnly: true, noEmit: false},
    BUILD_CONFIG,
  );
  const host = ts.createCompilerHost(parsed.options);
  const outputs = new Map<string, string>();

  host.writeFile = (fileName: string, content: string): void => {
    outputs.set(fileName.replaceAll('\\', '/'), content);
  };

  const program = ts.createProgram([INDEX_SOURCE], parsed.options, host);

  program.emit();

  const indexDts = [...outputs.entries()].find(([fileName]) => fileName.endsWith('/index.d.ts'))?.[1];

  if (indexDts === undefined) {
    throw new Error(`Could not emit the published declaration for ${INDEX_SOURCE}`);
  }

  return indexDts;
};

const PUBLISHED_INDEX_DECLARATION = publishedIndexDeclaration();

describe('@mndw/ui public surface', () => {
  it('publishes exactly the public types and values', () => {
    expect(exportedNames(PUBLISHED_INDEX_DECLARATION)).toEqual(EXPECTED_PUBLIC_EXPORTS);
  });

  it('strips internal declarations but keeps their runtime exports', async () => {
    const runtime = await import('./index.js');
    const published = new Set(exportedNames(PUBLISHED_INDEX_DECLARATION));

    for (const name of EXPECTED_INTERNAL_EXPORTS) {
      expect(published.has(name), name).toBe(false);
    }

    for (const name of EXPECTED_INTERNAL_RUNTIME_EXPORTS) {
      expect(runtime[name as keyof typeof runtime], name).toBeDefined();
    }
  });

  it('exposes exactly the workspace and published subpaths', () => {
    const packagePath = resolve(PACKAGE_ROOT, 'package.json');
    const packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as {
      exports: Record<string, unknown>;
      publishConfig: {exports: Record<string, unknown>};
    };

    expect(Object.keys(packageJson.exports).sort()).toEqual(EXPECTED_WORKSPACE_SUBPATHS);
    expect(Object.keys(packageJson.publishConfig.exports).sort()).toEqual(EXPECTED_PUBLISHED_SUBPATHS);
  });
});
