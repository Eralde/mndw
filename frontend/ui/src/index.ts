import type {OverlayService} from '@mndw/sdk';
import {MNDW_ACCORDION_ITEM_TAG, MndwAccordionItem} from './accordion/accordion-item.js';
import {MNDW_ACCORDION_TAG, MndwAccordion} from './accordion/accordion.js';
import {MNDW_BAR_CHART_TAG, MndwBarChart} from './charts/bar-chart.js';
import {MNDW_HEAT_STRIP_TAG, MndwHeatStrip} from './charts/heat-strip.js';
import {MNDW_LINE_CHART_TAG, MndwLineChart} from './charts/line-chart.js';
import {MNDW_SPARKLINE_TAG, MndwSparkline} from './charts/sparkline.js';
import {MNDW_BUTTON_TAG, MndwButton} from './button/button.js';
import {MNDW_CHECKBOX_TAG, MndwCheckbox} from './checkbox/checkbox.js';
import {MNDW_DROPZONE_TAG, MndwDropzone} from './dropzone/dropzone.js';
import {MNDW_EMPTY_STATE_TAG, MndwEmptyState} from './empty-state/empty-state.js';
import {MNDW_FIELD_TAG, MndwField} from './field/field.js';
import {MNDW_HELP_TAG, MndwHelp} from './help/help.js';
import {MNDW_ICON_TAG, MndwIcon} from './icon/icon.js';
import {setIconSpriteUrl} from './icon/sprite-config.js';
import {MNDW_INPUT_TAG, MndwInput} from './input/input.js';
import {adaptOverlayService} from './overlay-adapter.js';
import {setOverlayProvider} from './overlay.js';
import {MNDW_PROGRESS_TAG, MndwProgress} from './progress/progress.js';
import {MNDW_RADIO_GROUP_TAG, MndwRadioGroup} from './radio/radio-group.js';
import {MNDW_RADIO_TAG, MndwRadio} from './radio/radio.js';
import {MNDW_OPTION_TAG, MndwOption} from './select/option.js';
import {MNDW_SELECT_PANEL_TAG, MndwSelectPanel} from './select/select-panel.js';
import {MNDW_SELECT_TAG, MndwSelect} from './select/select.js';
import {MNDW_SCROLL_AREA_TAG, MndwScrollArea} from './scroll-area/scroll-area.js';
import {MNDW_SEGMENT_TAG, MndwSegment} from './segmented/segment.js';
import {MNDW_SEGMENTED_TAG, MndwSegmented} from './segmented/segmented.js';
import {MNDW_SLIDER_TAG, MndwSlider} from './slider/slider.js';
import {MNDW_STATUS_NOTICE_TAG, MndwStatusNotice} from './status-notice/status-notice.js';
import {MNDW_SPINNER_TAG, MndwSpinner} from './spinner/spinner.js';
import {MNDW_STATUS_DOT_TAG, MndwStatusDot} from './status-dot/status-dot.js';
import {MNDW_SWITCH_TAG, MndwSwitch} from './switch/switch.js';
import {MNDW_SWITCHPORT_TAG, MndwSwitchport} from './switchport/switchport.js';
import {MNDW_TAB_PANEL_TAG, MndwTabPanel} from './tabs/tab-panel.js';
import {MNDW_TAB_TAG, MndwTab} from './tabs/tab.js';
import {MNDW_TABS_TAG, MndwTabs} from './tabs/tabs.js';
import {MNDW_TEXTAREA_TAG, MndwTextarea} from './textarea/textarea.js';
import {MNDW_TOOLTIP_TAG, MndwTooltip} from './tooltip/tooltip.js';
import {setMndwUiLocale} from './i18n.js';
import {MNDW_COLUMN_MENU_TAG, MndwColumnMenu} from './table/column-menu.js';
import {MNDW_TABLE_TAG, MndwTable} from './table/table.js';

export {MNDW_ACCORDION_ITEM_TAG, MNDW_ACCORDION_TOGGLE_EVENT, MndwAccordionItem} from './accordion/accordion-item.js';
export type {MndwAccordionToggleDetail} from './accordion/accordion-item.js';
export {MNDW_ACCORDION_TAG, MndwAccordion} from './accordion/accordion.js';
export type {MndwAccordionChevron} from './accordion/accordion.js';
export {MNDW_BUTTON_TAG, MndwButton} from './button/button.js';
export type {MndwButtonVariant} from './button/button.js';
export type {MndwControlSize} from './styles/base.js';
export {MNDW_EMPTY_STATE_TAG, MndwEmptyState} from './empty-state/empty-state.js';
export type {MndwEmptyStateProps} from './empty-state/empty-state.js';
export {MNDW_BAR_CHART_TAG, MndwBarChart} from './charts/bar-chart.js';
export {MNDW_LINE_CHART_TAG, MndwLineChart} from './charts/line-chart.js';
export {MNDW_SPARKLINE_TAG, MndwSparkline} from './charts/sparkline.js';
export {MNDW_HEAT_STRIP_TAG, MndwHeatStrip} from './charts/heat-strip.js';
export type {
  MndwBarChartProps,
  MndwChartBand,
  MndwChartBandPoint,
  MndwChartColor,
  MndwChartDomain,
  MndwChartPoint,
  MndwChartPresentationProps,
  MndwChartSample,
  MndwChartSegment,
  MndwChartSeries,
  MndwChartTimeFormatter,
  MndwChartTooltipContent,
  MndwChartTooltipContext,
  MndwChartTooltipFormatter,
  MndwChartTooltipSample,
  MndwChartValueDomain,
  MndwChartValueFormatter,
  MndwHeatStripProps,
  MndwLineChartProps,
  MndwSparklineProps,
} from './charts/chart-types.js';
export {formatSpeed, getSpeedUpperLimit} from './charts/chart-utils.js';
export {MNDW_CHECKBOX_TAG, MndwCheckbox} from './checkbox/checkbox.js';
export {MndwBeforeChangeEvent} from './forms/before-change.js';
export {MNDW_DROPZONE_TAG, MndwDropzone} from './dropzone/dropzone.js';
export type {MndwDropzoneSize} from './dropzone/dropzone.js';
export {MNDW_FIELD_TAG, MndwField} from './field/field.js';
/** @internal */
export {MNDW_LABEL_CHANGE_EVENT} from './field/field.js';
export type {MndwLabelSource} from './field/field.js';
export {MNDW_HELP_TAG, MndwHelp} from './help/help.js';
export {MNDW_ICON_NAMES} from './icon/generated/names.js';
export {MNDW_ICON_TAG, MndwIcon, mndwIconHref} from './icon/icon.js';
export {subscribeIconSpriteUrl as subscribeMndwIconSprite} from './icon/sprite-config.js';
export type {MndwIconName} from './icon/generated/names.js';
export type {MndwIconSize} from './icon/icon.js';
export {MNDW_INPUT_TAG, MNDW_INPUT_TYPES, MndwInput} from './input/input.js';
export type {MndwInputType} from './input/input.js';
export {MNDW_OPTION_TAG, MndwOption} from './select/option.js';
export {MNDW_SELECT_PANEL_TAG} from './select/select-panel.js';
/** @internal */
export {MndwSelectPanel} from './select/select-panel.js';
export {MNDW_SELECT_CLOSE_EVENT, MNDW_SELECT_OPEN_EVENT, MNDW_SELECT_TAG, MndwSelect} from './select/select.js';
/** @internal */
export {MNDW_OPTION_CHANGE_EVENT} from './select/option.js';
export {MNDW_PROGRESS_TAG, MndwProgress} from './progress/progress.js';
export {MNDW_SPINNER_TAG, MndwSpinner} from './spinner/spinner.js';
export type {MndwSpinnerProps} from './spinner/spinner.js';
export {MNDW_RADIO_GROUP_TAG, MndwRadioGroup} from './radio/radio-group.js';
export {MNDW_RADIO_TAG, MndwRadio} from './radio/radio.js';
/** @internal */
export {MNDW_RADIO_CHANGE_EVENT} from './radio/radio.js';
export {MNDW_SCROLL_AREA_TAG, MndwScrollArea} from './scroll-area/scroll-area.js';
export {attachScrollbar} from './scroll-area/attach-scrollbar.js';
export type {AttachedScrollbar, ScrollbarOptions, ScrollbarOverscroll} from './scroll-area/attach-scrollbar.js';
export {attachReorder} from './reorder/reorder.js';
export type {
  AttachedReorder,
  ReorderAnnouncementKind,
  ReorderLabels,
  ReorderLabelValues,
  ReorderMove,
  ReorderOptions,
  ReorderPosition,
  ReorderPreview,
  ReorderPreviewResult,
} from './reorder/reorder.js';
export {ScrollbarController} from './scroll-area/scrollbar-controller.js';
export {MNDW_SEGMENT_TAG, MndwSegment} from './segmented/segment.js';
/** @internal */
export {MNDW_SEGMENT_CHANGE_EVENT} from './segmented/segment.js';
export {MNDW_SEGMENTED_TAG, MndwSegmented} from './segmented/segmented.js';
export {MNDW_SLIDER_TAG, MndwSlider} from './slider/slider.js';
export {MNDW_STATUS_NOTICE_TAG, MndwStatusNotice} from './status-notice/status-notice.js';
export type {MndwStatusNoticeTone} from './status-notice/status-notice.js';
export {MNDW_STATUS_DOT_TAG, MndwStatusDot} from './status-dot/status-dot.js';
export type {MndwStatusDotProps, MndwStatusDotState} from './status-dot/status-dot.js';
export {MNDW_SWITCH_TAG, MndwSwitch} from './switch/switch.js';
export {MNDW_SWITCHPORT_TAG, MndwSwitchport} from './switchport/switchport.js';
export type {
  MndwSwitchportColor,
  MndwSwitchportCombo,
  MndwSwitchportMedium,
  MndwSwitchportType,
} from './switchport/switchport.js';
export {MNDW_TAB_PANEL_TAG, MndwTabPanel} from './tabs/tab-panel.js';
export {MNDW_TAB_TAG, MndwTab} from './tabs/tab.js';
export {MNDW_TAB_CHANGE_EVENT, MNDW_TABS_TAG, MndwTabs} from './tabs/tabs.js';
export type {MndwTabChangeDetail} from './tabs/tabs.js';
export {MNDW_TEXTAREA_TAG, MndwTextarea} from './textarea/textarea.js';
export {MNDW_TOOLTIP_TAG, MndwTooltip} from './tooltip/tooltip.js';
export type {MndwTooltipPlacement} from './tooltip/tooltip.js';
export {MNDW_COLUMN_MENU_TAG} from './table/column-menu.js';
/** @internal */
export {MndwColumnMenu} from './table/column-menu.js';
export {MNDW_TABLE_TAG, MndwTable} from './table/table.js';
export {getMndwUiLocale, getMndwUiText, setMndwUiLocale, subscribeMndwUiLocale} from './i18n.js';
/** @internal */
export {composedContains, createFocusTrap, deepActiveElement, tabbableElements} from './focus.js';
/** @internal */
export type {FocusTrap, FocusTrapOptions} from './focus.js';
/** @internal */
export {LocaleController} from './locale-controller.js';
/** @internal */
export type {LocaleControllerOptions} from './locale-controller.js';
export {column} from './table/table-builder.js';
export type {ColumnBuilder} from './table/table-builder.js';
export {
  DETAIL_COL_ID,
  MNDW_COLUMN_VISIBILITY_CHANGE_EVENT,
  MNDW_ERROR_EVENT,
  MNDW_ROW_ACTIVATE_EVENT,
  MNDW_ROW_EXPAND_EVENT,
  MNDW_ROW_REORDER_EVENT,
  MNDW_SELECTION_CHANGE_EVENT,
  MNDW_SORT_CHANGE_EVENT,
} from './table/table-types.js';
export type {
  BadgeTone,
  CellAlign,
  CellContext,
  CellKind,
  CellProps,
  CellRenderer,
  Column,
  ColumnDef,
  MndwColumnVisibilityChangeDetail,
  MndwErrorDetail,
  MndwRowActivateDetail,
  MndwRowExpandDetail,
  MndwRowReorderDetail,
  MndwSelectionChangeDetail,
  MndwSortChangeDetail,
  MndwTableLabels,
  MndwTableProps,
  PinDescriptor,
  PinState,
  RowKey,
  ScrollToRowOptions,
  SortState,
  StringKeyOf,
  Violation,
} from './table/table-types.js';
/** @internal */
export {createGeneratedAttribute, createLocalizedProperty} from './localized-property.js';
export type {UiCloseReason, UiLayer, UiLayerOptions, UiLayerPresentation, UiOverlayProvider} from './overlay.js';
export {computeTooltipCoords} from './position/position.js';
export type {AnchorRect, PositionSize, TooltipCoords, TooltipPlacement, ViewportSize} from './position/position.js';
/** @internal */
export {
  availablePopoverHeight,
  coercePlacement,
  computePopoverCoords,
  isMobileSheet,
  MOBILE_OVERLAY_MAX_WIDTH,
  POPOVER_ANCHOR_GAP,
  POPOVER_FLIP_ORDER,
  resolveSizing,
  SELECT_ANCHOR_GAP,
  SELECT_MOBILE_MAX_WIDTH,
  SELECT_VIEWPORT_PADDING,
  selectPresentation,
  VIEWPORT_PADDING,
} from './position/position.js';
/** @internal */
export type {PopoverCoords, ResolvedSizing} from './position/position.js';

export interface MndwUiDeps {
  overlay?: OverlayService;
  initialLocale?: string;
  iconSpriteUrl?: string;
}

const REGISTRY: [string, CustomElementConstructor][] = [
  [MNDW_ACCORDION_ITEM_TAG, MndwAccordionItem],
  [MNDW_ACCORDION_TAG, MndwAccordion],
  [MNDW_BAR_CHART_TAG, MndwBarChart],
  [MNDW_BUTTON_TAG, MndwButton],
  [MNDW_CHECKBOX_TAG, MndwCheckbox],
  [MNDW_DROPZONE_TAG, MndwDropzone],
  [MNDW_EMPTY_STATE_TAG, MndwEmptyState],
  [MNDW_FIELD_TAG, MndwField],
  [MNDW_HELP_TAG, MndwHelp],
  [MNDW_ICON_TAG, MndwIcon],
  [MNDW_INPUT_TAG, MndwInput],
  [MNDW_LINE_CHART_TAG, MndwLineChart],
  [MNDW_OPTION_TAG, MndwOption],
  [MNDW_PROGRESS_TAG, MndwProgress],
  [MNDW_RADIO_GROUP_TAG, MndwRadioGroup],
  [MNDW_RADIO_TAG, MndwRadio],
  [MNDW_SCROLL_AREA_TAG, MndwScrollArea],
  [MNDW_SELECT_PANEL_TAG, MndwSelectPanel],
  [MNDW_SELECT_TAG, MndwSelect],
  [MNDW_SEGMENT_TAG, MndwSegment],
  [MNDW_SEGMENTED_TAG, MndwSegmented],
  [MNDW_HEAT_STRIP_TAG, MndwHeatStrip],
  [MNDW_SLIDER_TAG, MndwSlider],
  [MNDW_SPARKLINE_TAG, MndwSparkline],
  [MNDW_STATUS_NOTICE_TAG, MndwStatusNotice],
  [MNDW_SPINNER_TAG, MndwSpinner],
  [MNDW_STATUS_DOT_TAG, MndwStatusDot],
  [MNDW_SWITCH_TAG, MndwSwitch],
  [MNDW_SWITCHPORT_TAG, MndwSwitchport],
  [MNDW_TAB_PANEL_TAG, MndwTabPanel],
  [MNDW_TAB_TAG, MndwTab],
  [MNDW_TABS_TAG, MndwTabs],
  [MNDW_TEXTAREA_TAG, MndwTextarea],
  [MNDW_TOOLTIP_TAG, MndwTooltip],
  [MNDW_TABLE_TAG, MndwTable],
  [MNDW_COLUMN_MENU_TAG, MndwColumnMenu],
];

export function defineMndwUi(deps?: MndwUiDeps): void {
  if (deps?.initialLocale !== undefined) {
    setMndwUiLocale(deps.initialLocale);
  }

  if (deps?.overlay) {
    setOverlayProvider(adaptOverlayService(deps.overlay));
  }

  if (deps?.iconSpriteUrl !== undefined) {
    setIconSpriteUrl(deps.iconSpriteUrl);
  }

  for (const [tag, constructor] of REGISTRY) {
    if (!customElements.get(tag)) {
      customElements.define(tag, constructor);
    }
  }
}
