// @vitest-environment happy-dom
import type {OverlayService} from '@mndw/sdk';
import {afterEach, describe, expect, expectTypeOf, it, vi} from 'vitest';
import {
  LocaleController,
  type LocaleControllerOptions,
  type MndwAccordion,
  type MndwAccordionItem,
  MndwBarChart,
  type MndwBarChartProps,
  type MndwButton,
  type MndwChartDomain,
  type MndwChartPoint,
  type MndwChartSample,
  type MndwChartSeries,
  type MndwChartTooltipContent,
  type MndwChartTooltipContext,
  type MndwChartTooltipFormatter,
  type MndwChartTooltipSample,
  type MndwChartValueFormatter,
  type MndwCheckbox,
  type MndwColumnMenu,
  type MndwDropzone,
  type MndwEmptyState,
  MndwHeatStrip,
  type MndwHeatStripProps,
  type MndwIconName,
  MndwLineChart,
  type MndwLineChartProps,
  type MndwOption,
  type MndwProgress,
  type MndwRadio,
  type MndwRadioGroup,
  type MndwScrollArea,
  type MndwSelect,
  type MndwSelectPanel,
  MndwSparkline,
  type MndwSparklineProps,
  type MndwSpinner,
  type MndwStatusDot,
  MndwSwitchport,
  type MndwSwitchportColor,
  type MndwSwitchportCombo,
  type MndwSwitchportMedium,
  type MndwSwitchportType,
  type MndwTable,
  POPOVER_FLIP_ORDER,
  computePopoverCoords,
  computeTooltipCoords,
  createFocusTrap,
  defineMndwUi,
  formatSpeed,
  getMndwUiText,
  mndwIconHref,
  resolveSizing,
  setMndwUiLocale,
  subscribeMndwIconSprite,
  tabbableElements,
} from './index.js';
import {getOverlayProvider, setOverlayProvider} from './overlay.js';

afterEach(() => {
  setMndwUiLocale('en');
  setOverlayProvider(undefined);
});

const TAG_EXPORT_NAME = /^MNDW_[A-Z0-9_]+_TAG$/;
const CUSTOM_ELEMENT_TAG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

function publicElementTags(exports: Record<string, unknown>): string[] {
  return Object.entries(exports).flatMap(([name, value]) => {
    return TAG_EXPORT_NAME.test(name) && typeof value === 'string' && CUSTOM_ELEMENT_TAG.test(value) ? [value] : [];
  });
}

function isolatedCustomElementRegistry(): CustomElementRegistry {
  const Registry = CustomElementRegistry as unknown as new(target: Window) => CustomElementRegistry;

  return new Registry(window);
}

describe('defineMndwUi', () => {
  it('registers every publicly exported element tag in an isolated registry', async () => {
    const expectedTags = publicElementTags(await import('./index.js'));

    expect(expectedTags.length).toBeGreaterThan(0);

    const registry = isolatedCustomElementRegistry();

    vi.stubGlobal('customElements', registry);

    try {
      defineMndwUi();
    } finally {
      vi.unstubAllGlobals();
    }

    for (const tag of expectedTags) {
      expect(registry.get(tag), tag).toBeDefined();
    }
  });

  it('types shipped custom elements by tag name', () => {
    expectTypeOf(document.querySelector('mndw-accordion')).toEqualTypeOf<MndwAccordion | null>();
    expectTypeOf(document.querySelector('mndw-accordion-item')).toEqualTypeOf<MndwAccordionItem | null>();
    expectTypeOf(document.querySelector('mndw-button')).toEqualTypeOf<MndwButton | null>();
    expectTypeOf(document.querySelector('mndw-checkbox')).toEqualTypeOf<MndwCheckbox | null>();
    expectTypeOf(document.querySelector('mndw-dropzone')).toEqualTypeOf<MndwDropzone | null>();
    expectTypeOf(document.querySelector('mndw-select')).toEqualTypeOf<MndwSelect | null>();
    expectTypeOf(document.querySelector('mndw-select-panel')).toEqualTypeOf<MndwSelectPanel | null>();
    expectTypeOf(document.querySelector('mndw-option')).toEqualTypeOf<MndwOption | null>();
    expectTypeOf(document.querySelector('mndw-scroll-area')).toEqualTypeOf<MndwScrollArea | null>();
    expectTypeOf(document.querySelector('mndw-progress')).toEqualTypeOf<MndwProgress | null>();
    expectTypeOf(document.querySelector('mndw-spinner')).toEqualTypeOf<MndwSpinner | null>();
    expectTypeOf(document.querySelector('mndw-status-dot')).toEqualTypeOf<MndwStatusDot | null>();
    expectTypeOf(document.querySelector('mndw-empty-state')).toEqualTypeOf<MndwEmptyState | null>();
    expectTypeOf(document.querySelector('mndw-radio-group')).toEqualTypeOf<MndwRadioGroup | null>();
    expectTypeOf(document.querySelector('mndw-radio')).toEqualTypeOf<MndwRadio | null>();
    expectTypeOf(document.querySelector('mndw-switchport')).toEqualTypeOf<MndwSwitchport | null>();
    expectTypeOf(document.querySelector('mndw-line-chart')).toEqualTypeOf<MndwLineChart | null>();
    expectTypeOf(document.querySelector('mndw-bar-chart')).toEqualTypeOf<MndwBarChart | null>();
    expectTypeOf(document.querySelector('mndw-sparkline')).toEqualTypeOf<MndwSparkline | null>();
    expectTypeOf(document.querySelector('mndw-heat-strip')).toEqualTypeOf<MndwHeatStrip | null>();
    expectTypeOf(document.querySelector('mndw-table')).toEqualTypeOf<MndwTable | null>();
    expectTypeOf(document.querySelector('mndw-column-menu')).toEqualTypeOf<MndwColumnMenu | null>();
  });

  it('exports chart contracts and formatting', () => {
    expect(MndwLineChart).toBeDefined();
    expect(MndwBarChart).toBeDefined();
    expect(MndwSparkline).toBeDefined();
    expect(MndwHeatStrip).toBeDefined();
    expect(LocaleController).toBeDefined();
    expectTypeOf<LocaleControllerOptions>().toEqualTypeOf<{applyLocale?: () => void}>();
    expect(formatSpeed(1500)).toBe('1.5 Kb/s');
    expectTypeOf<MndwChartSample>().toMatchTypeOf<{value: number; time?: number}>();
    expectTypeOf<MndwBarChartProps['valueFormatter']>()
      .toEqualTypeOf<MndwChartValueFormatter | undefined>();
    expectTypeOf<MndwSparklineProps['points']>().toEqualTypeOf<readonly MndwChartSample[] | undefined>();
    expectTypeOf<MndwSparklineProps['timeDomain']>().toEqualTypeOf<MndwChartDomain | undefined>();
    expectTypeOf<MndwBarChartProps['points']>().toEqualTypeOf<readonly MndwChartPoint[] | undefined>();
    expectTypeOf<MndwLineChartProps['series']>().toEqualTypeOf<readonly MndwChartSeries[] | undefined>();
    expectTypeOf<MndwHeatStripProps['max']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<MndwSparklineProps>().not.toHaveProperty('values');
    expectTypeOf<MndwSparklineProps>().not.toHaveProperty('times');
    expectTypeOf<MndwHeatStripProps>().not.toHaveProperty('values');
    expectTypeOf<MndwHeatStripProps>().not.toHaveProperty('times');
  });

  it('exports the switchport contracts', () => {
    expect(MndwSwitchport).toBeDefined();
    expectTypeOf<MndwSwitchportType>().toEqualTypeOf<'ethernet' | 'sfp' | 'dsl'>();
    expectTypeOf<MndwSwitchportColor>().toEqualTypeOf<'blue' | 'gray' | 'orange'>();
    expectTypeOf<MndwSwitchportCombo>().toEqualTypeOf<'none' | 'ethernet-sfp' | 'sfp-ethernet'>();
    expectTypeOf<MndwSwitchportMedium>().toEqualTypeOf<'ethernet' | 'sfp'>();
  });

  it('exports the focus-trap utilities', () => {
    expect(typeof createFocusTrap).toBe('function');
    expect(typeof tabbableElements).toBe('function');
  });

  it('is idempotent — the registry is page-global and cannot be redefined', () => {
    defineMndwUi();

    expect(() => defineMndwUi()).not.toThrow();
  });

  it('keeps an injected overlay when called again without one', () => {
    const service = {createLayer: vi.fn(), open: vi.fn(), confirm: vi.fn(), closeAll: vi.fn()} as OverlayService;

    defineMndwUi({overlay: service});

    const injected = getOverlayProvider();

    defineMndwUi();

    expect(getOverlayProvider()).toBe(injected);
  });

  it('replaces the provider when a new overlay is supplied', () => {
    const first = {createLayer: vi.fn(), open: vi.fn(), confirm: vi.fn(), closeAll: vi.fn()} as OverlayService;
    const second = {createLayer: vi.fn(), open: vi.fn(), confirm: vi.fn(), closeAll: vi.fn()} as OverlayService;

    defineMndwUi({overlay: first});

    const before = getOverlayProvider();

    defineMndwUi({overlay: second});

    expect(getOverlayProvider()).not.toBe(before);
  });

  it('accepts an initial locale without changing the setter contract', () => {
    defineMndwUi({initialLocale: 'ru'});

    expect(getMndwUiText('select.placeholder')).toBe('Выберите…');
  });
});

describe('chart tooltip formatter exports', () => {
  it('exports the chart tooltip formatter contract as a property-only option', () => {
    expect(MndwLineChart.properties.tooltipFormatter).toEqual({attribute: false});
    expect(MndwBarChart.properties.tooltipFormatter).toEqual({attribute: false});
    expectTypeOf<MndwChartTooltipSample>().toEqualTypeOf<{
      readonly seriesId: string;
      readonly label: string;
      readonly value: number;
      readonly time: number;
    }>();
    expectTypeOf<MndwChartTooltipContext>().toEqualTypeOf<{
      readonly time: number;
      readonly samples: readonly MndwChartTooltipSample[];
    }>();
    expectTypeOf<MndwChartTooltipContent>().toEqualTypeOf<{
      readonly title?: string;
      readonly rows: readonly {readonly label: string; readonly value: string}[];
    }>();
    expectTypeOf<MndwChartTooltipFormatter>().toEqualTypeOf<
      (context: MndwChartTooltipContext) => MndwChartTooltipContent | null
    >();
    expectTypeOf<MndwLineChartProps['tooltipFormatter']>().toEqualTypeOf<MndwChartTooltipFormatter | undefined>();
    expectTypeOf<MndwBarChartProps['tooltipFormatter']>().toEqualTypeOf<MndwChartTooltipFormatter | undefined>();
  });
});

describe('positioning exports', () => {
  it('publishes helpers for host overlay consumers', () => {
    expect(POPOVER_FLIP_ORDER).toEqual(['bottom-start', 'top-start', 'bottom-end', 'top-end']);
    expect(typeof computePopoverCoords).toBe('function');
    expect(typeof computeTooltipCoords).toBe('function');
    expect(typeof resolveSizing).toBe('function');
  });
});

describe('icon sprite exports', () => {
  it('publishes typed href and sprite change helpers', () => {
    expect(mndwIconHref('activity')).toBe('');
    expect(typeof subscribeMndwIconSprite).toBe('function');
    expectTypeOf(mndwIconHref).toEqualTypeOf<(name: MndwIconName) => string>();
    expectTypeOf(subscribeMndwIconSprite).toEqualTypeOf<(callback: () => void) => () => void>();
  });
});
