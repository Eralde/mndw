export interface UiCatalogEntry {
  readonly slug: string;
  readonly title: string;
  readonly sidebarTitle: string;
  readonly summary: string;
  readonly tags: readonly string[];
}

export const UI_CATALOG: readonly UiCatalogEntry[] = [
  {
    slug: 'button',
    title: '<mndw-button>',
    sidebarTitle: '&lt;mndw-button&gt;',
    summary: 'variant="primary", "secondary", "ghost", or "danger"; type="button", "submit", or "reset".',
    tags: ['mndw-button'],
  },
  {
    slug: 'icon',
    title: '<mndw-icon>',
    sidebarTitle: '&lt;mndw-icon&gt;',
    summary: 'Renders one Lucide symbol from the shared sprite; name and label; host supplies iconSpriteUrl.',
    tags: ['mndw-icon'],
  },
  {
    slug: 'checkbox',
    title: '<mndw-checkbox>',
    sidebarTitle: '&lt;mndw-checkbox&gt;',
    summary: 'Emits native input and change; cancelable mndwbeforechange; form-associated.',
    tags: ['mndw-checkbox'],
  },
  {
    slug: 'switch',
    title: '<mndw-switch>',
    sidebarTitle: '&lt;mndw-switch&gt;',
    summary:
      'role="switch" on the host; immediate-effect toggle. Emits native input and change; cancelable mndwbeforechange.',
    tags: ['mndw-switch'],
  },
  {
    slug: 'switchport',
    title: '<mndw-switchport>',
    sidebarTitle: '&lt;mndw-switchport&gt;',
    summary: 'Decorative Ethernet, SFP, DSL, and combo port art; the caller owns the button and accessible name.',
    tags: ['mndw-switchport'],
  },
  {
    slug: 'input',
    title: '<mndw-input>',
    sidebarTitle: '&lt;mndw-input&gt;',
    summary: 'Native inner <input> with delegated focus. Emits native input and change.',
    tags: ['mndw-input'],
  },
  {
    slug: 'textarea',
    title: '<mndw-textarea>',
    sidebarTitle: '&lt;mndw-textarea&gt;',
    summary: 'Native inner <textarea>; rows sizing with opt-in autosize. Same events.',
    tags: ['mndw-textarea'],
  },
  {
    slug: 'field',
    title: '<mndw-field>',
    sidebarTitle: '&lt;mndw-field&gt;',
    summary: 'Light-DOM label/hint/error wrapper for a single control. Renders no shadow root.',
    tags: ['mndw-field'],
  },
  {
    slug: 'select',
    title: '<mndw-select>',
    sidebarTitle: '&lt;mndw-select&gt;',
    summary: 'Slotted <mndw-option> children. Emits native input and change.',
    tags: ['mndw-select', 'mndw-option', 'mndw-select-panel'],
  },
  {
    slug: 'segmented',
    title: '<mndw-segmented>',
    sidebarTitle: '&lt;mndw-segmented&gt;',
    summary: 'role="radiogroup" with slotted <mndw-segment> children. Emits native input and change.',
    tags: ['mndw-segmented', 'mndw-segment'],
  },
  {
    slug: 'radio-group',
    title: '<mndw-radio-group>',
    sidebarTitle: '&lt;mndw-radio-group&gt;',
    summary: 'role="radiogroup" with slotted <mndw-radio> children. Emits native input and change.',
    tags: ['mndw-radio-group', 'mndw-radio'],
  },
  {
    slug: 'slider',
    title: '<mndw-slider>',
    sidebarTitle: '&lt;mndw-slider&gt;',
    summary: 'role="slider" on the host; numeric range with pointer drag. Emits native input and change.',
    tags: ['mndw-slider'],
  },
  {
    slug: 'tabs',
    title: '<mndw-tabs>',
    sidebarTitle: '&lt;mndw-tabs&gt;',
    summary: 'Container owning an internal tablist, the active value, and its children\'s ARIA. Emits mndwtabchange.',
    tags: ['mndw-tabs', 'mndw-tab', 'mndw-tab-panel'],
  },
  {
    slug: 'accordion',
    title: '<mndw-accordion>',
    sidebarTitle: '&lt;mndw-accordion&gt;',
    summary: 'Collapsible blocks, one or several open; title, actions, and always-visible status slots.',
    tags: ['mndw-accordion', 'mndw-accordion-item'],
  },
  {
    slug: 'tooltip',
    title: '<mndw-tooltip>',
    sidebarTitle: '&lt;mndw-tooltip&gt;',
    summary: 'Describes its first slotted element on hover and focus. Not form-associated.',
    tags: ['mndw-tooltip'],
  },
  {
    slug: 'progress',
    title: '<mndw-progress>',
    sidebarTitle: '&lt;mndw-progress&gt;',
    summary: 'role="progressbar" through ElementInternals; value/max when known, indeterminate without a value.',
    tags: ['mndw-progress'],
  },
  {
    slug: 'dropzone',
    title: '<mndw-dropzone>',
    sidebarTitle: '&lt;mndw-dropzone&gt;',
    summary: 'Dashed drop target with a browse button; a drop or a pick emits one event with the files.',
    tags: ['mndw-dropzone'],
  },
  {
    slug: 'status-notice',
    title: '<mndw-status-notice>',
    sidebarTitle: '&lt;mndw-status-notice&gt;',
    summary:
      'Info, warning, or error notice with message, details, and actions slots; only the message is a live region.',
    tags: ['mndw-status-notice'],
  },
  {
    slug: 'scroll-area',
    title: '<mndw-scroll-area>',
    sidebarTitle: '&lt;mndw-scroll-area&gt;',
    summary: 'Native viewport with an always-visible bespoke scrollbar when content overflows.',
    tags: ['mndw-scroll-area'],
  },
  {
    slug: 'table',
    title: '<mndw-table>',
    sidebarTitle: '&lt;mndw-table&gt;',
    summary:
      'Framework-neutral data table; columns/rows as properties, controlled sort/selection/visibility, custom light-DOM cell renderers.',
    tags: ['mndw-table', 'mndw-column-menu'],
  },
  {
    slug: 'line-chart',
    title: '<mndw-line-chart>',
    sidebarTitle: '&lt;mndw-line-chart&gt;',
    summary: 'Timestamped multi-series line/area chart; data is assigned through properties.',
    tags: ['mndw-line-chart'],
  },
  {
    slug: 'bar-chart',
    title: '<mndw-bar-chart>',
    sidebarTitle: '&lt;mndw-bar-chart&gt;',
    summary: 'Timestamped positional bar chart; data is assigned through properties.',
    tags: ['mndw-bar-chart'],
  },
  {
    slug: 'sparkline',
    title: '<mndw-sparkline>',
    sidebarTitle: '&lt;mndw-sparkline&gt;',
    summary: 'Compact percentage bar chart; data is assigned through points.',
    tags: ['mndw-sparkline'],
  },
  {
    slug: 'heat-strip',
    title: '<mndw-heat-strip>',
    sidebarTitle: '&lt;mndw-heat-strip&gt;',
    summary: 'Compact utilization heat strip; data is assigned through points.',
    tags: ['mndw-heat-strip'],
  },
  {
    slug: 'css-classes',
    title: 'CSS classes',
    sidebarTitle: 'CSS classes',
    summary: 'Global layout, status, form, and table styles for consistent pages.',
    tags: [],
  },
  {
    slug: 'typography',
    title: 'Typography',
    sidebarTitle: 'Typography',
    summary: 'Seven text roles as tokens and classes; body text is 14 px.',
    tags: [],
  },
];
