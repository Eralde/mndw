import {readFile, readdir} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect, it} from 'vitest';

const globalCss = resolve(dirname(fileURLToPath(import.meta.url)), 'global.css');

it('keeps visually hidden text available to assistive technology', async () => {
  const source = await readFile(globalCss, 'utf8');
  const rule = source.match(/\.mndw-visually-hidden\s*\{([^}]*)\}/u)?.[1] ?? '';

  expect(rule).toContain('position: absolute;');
  expect(rule).toContain('width: 1px;');
  expect(rule).toContain('height: 1px;');
  expect(rule).toContain('overflow: hidden;');
  expect(rule).toContain('clip-path: inset(50%);');
  expect(rule).toContain('white-space: nowrap;');
  expect(rule).not.toContain('display: none;');
  expect(rule).not.toContain('visibility: hidden;');
});

it('leaves the standard scrollbar properties to the kit class', async () => {
  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const files = (await readdir(srcDir, {recursive: true})).filter((file) => /\.(?:css|svelte)$/u.test(file));
  const offenders: string[] = [];

  expect(files).toContain(join('styles', 'global.css'));

  for (const file of files) {
    const source = await readFile(join(srcDir, file), 'utf8');

    if (/scrollbar-(?:color|width)\s*:/u.test(source)) {
      offenders.push(file);
    }
  }

  // `scrollbar-color` is inherited and switches Chromium's ::-webkit-scrollbar shape off for a whole subtree, so only
  // the `.mndw-scrollbar` rule in @mndw/ui may set it (scrollbar.contract.test.ts there).
  expect(offenders).toEqual([]);
  expect(await readFile(globalCss, 'utf8')).not.toContain('.mndw-scrollbar');
});

it('preserves tab-panel host padding after the universal reset', async () => {
  const source = await readFile(globalCss, 'utf8');

  expect(source).toMatch(/mndw-tab-panel\s*\{[\s\S]*padding:\s*var\(--mndw-space-3\);/u);
});

it('sets page text and headings in typography roles', async () => {
  const source = await readFile(globalCss, 'utf8');
  const rule = (selector: string): string =>
    [...source.matchAll(new RegExp(`(?:^|\\n)${selector}\\s*\\{([^}]*)\\}`, 'gu'))].map((match) => match[1]).join('');

  expect(rule('body')).toContain('font: var(--mndw-type-body);');
  expect(rule('h1')).toContain('font: var(--mndw-type-heading-1);');
  expect(rule('h2')).toContain('font: var(--mndw-type-heading-2);');
  expect(rule('h3,\\s*h4')).toContain('font: var(--mndw-type-heading-3);');
  expect(rule('\\.mndw-grid-tile__title')).toContain('font: var(--mndw-type-heading-3);');
  expect(rule('\\.mndw-grid-tile__title')).not.toContain('font-size');
});

it('makes the plugin container an inline-size container named mndw-tile', async () => {
  const source = await readFile(globalCss, 'utf8');
  const rule = source.match(/\n\.mndw-grid-tile__mount\s*\{([^}]*)\}/u)?.[1] ?? '';

  // Size containment would collapse the mount where fit-height and the mobile tile measure it at `height: auto`.
  expect(rule).toContain('container: mndw-tile / inline-size;');
  expect(rule).not.toMatch(/container-type:\s*(?:size|normal)/u);
});

it('removes first-heading margin inside settings tab panels', async () => {
  const source = await readFile(globalCss, 'utf8');

  expect(source).toMatch(
    /\.mndw-settings mndw-tab-panel > :first-child > h2,[\s\S]*\.mndw-settings mndw-tab-panel > :first-child > :first-child > h2[\s\S]*margin-top:\s*0;/u,
  );
});

it('gives tile header controls visible 44px targets on touch and mobile layouts', async () => {
  const source = await readFile(globalCss, 'utf8');

  expect(source).toMatch(
    /@media \(pointer: coarse\) \{[\s\S]*?\.mndw-grid-tile__close,\s*\.mndw-mobile-dashboard \.mndw-grid-tile__close \{[\s\S]*?width: 2\.75rem;[\s\S]*?height: var\(--mndw-tile-action-h\);[\s\S]*?opacity: 1;/u,
  );
  expect(source).toMatch(
    /\.mndw-mobile-dashboard \.mndw-grid-tile__close \{[\s\S]*?width: 2\.75rem;[\s\S]*?height: var\(--mndw-tile-action-h\);[\s\S]*?opacity: 1;/u,
  );
  expect(source).toMatch(
    /\.mndw-mobile-dashboard \.mndw-grid-tile__header \{[\s\S]*?--mndw-tile-action-size: 2\.75rem;[\s\S]*?min-height: 2\.75rem;/u,
  );
  expect(source).toMatch(
    /@media \(pointer: coarse\) \{[\s\S]*?\.mndw-grid-tile__header \{[\s\S]*?--mndw-tile-action-size: 2\.75rem;[\s\S]*?min-height: 2\.75rem;/u,
  );
});

it('keeps tile overflow menu items readable, keyboard-visible, and touch-sized', async () => {
  const source = await readFile(globalCss, 'utf8');
  const menuRule = source.match(/\.mndw-grid-tile-menu\s*\{([^}]*)\}/u)?.[1] ?? '';
  const itemRule = source.match(/\.mndw-grid-tile-menu__item\s*\{([^}]*)\}/u)?.[1] ?? '';
  const focusRule = source.match(/\.mndw-grid-tile-menu__item:focus-visible\s*\{([^}]*)\}/u)?.[1] ?? '';

  expect(menuRule).toContain('overflow: auto;');
  expect(menuRule).toContain('background: var(--mndw-surface-raised);');
  expect(itemRule).toContain('min-height: var(--mndw-target-min);');
  expect(itemRule).toContain('text-align: start;');
  expect(focusRule).toContain('outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);');
});

it('paints the new tile highlight above content while keeping the close button above it', async () => {
  const source = await readFile(globalCss, 'utf8');
  const highlightRule = source.match(/\.mndw-grid-tile--newly-added::after\s*\{([^}]*)\}/u)?.[1] ?? '';
  const reducedMotionRule =
    source.match(/@media \(prefers-reduced-motion: reduce\) \{\s*\.mndw-grid-tile--newly-added::after\s*\{([^}]*)\}/u)
      ?.[1]
      ?? '';

  expect(source).toMatch(/\.mndw-grid-tile\s*\{[^}]*position: relative;/u);
  expect(highlightRule).toContain('content: \'\';');
  expect(highlightRule).toContain('position: absolute;');
  expect(highlightRule).toContain('inset: 0;');
  expect(highlightRule).toContain('z-index: 1;');
  expect(highlightRule).toContain('pointer-events: none;');
  expect(highlightRule).toContain('border-radius: inherit;');
  expect(highlightRule).toContain('animation: mndw-newly-added-highlight 1.6s ease-out;');
  expect(reducedMotionRule).toContain('box-shadow: inset 0 0 0 2px var(--mndw-accent);');
  expect(reducedMotionRule).toContain('animation: none;');
  expect(source).toMatch(/\.mndw-grid-tile__header\s*\{[^}]*display: flex;[^}]*min-height: 2rem;/u);
  expect(source).toMatch(/\.mndw-grid-tile__close\s*\{[^}]*position: relative;[^}]*z-index: 2;[^}]*flex: 0 0 auto;/u);
  expect(source).toMatch(/\.mndw-grid-tile__close\s*\{[^}]*margin-inline: var\(--mndw-space-1\);/u);
  expect(source).not.toMatch(/\.mndw-grid-tile__close\s*\{[^}]*position: absolute;/u);
});

it('keeps add-widget columns aligned and focus outlines inside the scroll area', async () => {
  const source = await readFile(globalCss, 'utf8');
  const panelRule = source.match(/\.mndw-floating-panel\s*\{([^}]*)\}/u)?.[1] ?? '';
  const buttonRule = source.match(/\.mndw-floating-panel > mndw-button::part\(button\)\s*\{([^}]*)\}/u)?.[1] ?? '';
  const wrappingRule = source.match(
    /\.mndw-floating-panel__label,\s*\.mndw-floating-panel__description\s*\{([^}]*)\}/u,
  )?.[1] ?? '';

  expect(panelRule).toContain('width: min(520px, calc(100vw - 32px));');
  expect(panelRule).toContain('padding: calc(var(--mndw-focus-w) + 0.0625rem);');
  expect(panelRule).toContain('margin: calc(0rem - var(--mndw-focus-w) - 0.0625rem);');
  expect(buttonRule).toContain('display: grid;');
  expect(buttonRule).toContain('grid-template-columns: minmax(0, 9rem) minmax(0, 1fr);');
  expect(buttonRule).toContain('column-gap: 0.5rem;');
  expect(buttonRule).toContain('align-items: start;');
  expect(buttonRule).toContain('text-align: left;');
  expect(buttonRule).not.toContain('justify-content: flex-start;');
  expect(buttonRule).not.toContain('8ch');
  expect(wrappingRule).toContain('overflow-wrap: anywhere;');
});

it('insets the plugin navigation separator like sidebar links', async () => {
  const source = await readFile(globalCss, 'utf8');
  const separatorRule = source.match(/\.mndw-sidebar__separator\s*\{([^}]*)\}/u)?.[1] ?? '';

  expect(separatorRule).toContain('margin: 0.75rem 1rem;');
  expect(separatorRule).toContain('border: 0;');
  expect(separatorRule).toContain('border-top: 1px solid var(--mndw-border);');
  expect(source).not.toContain('.mndw-sidebar__section-label');
});

it('sizes tile header controls to 44px on mobile and coarse pointers', async () => {
  const source = await readFile(globalCss, 'utf8');
  const rem = (declarations: string, property: string): number => {
    const value = declarations.match(new RegExp(`(?:^|[\\s;{])${property}:\\s*([\\d.]+)rem`, 'u'))?.[1];

    expect(value, `${property} in ${declarations}`).toBeDefined();

    return Number(value);
  };
  const ruleBody = (selector: string, from = 0): string => {
    const start = source.indexOf(`${selector} {`, from);

    expect(start, selector).toBeGreaterThanOrEqual(0);

    return source.slice(start, source.indexOf('}', start));
  };
  // The close rule is grouped under coarse pointers; the header has a coarse block of its own.
  const coarse = source.lastIndexOf(
    '@media (pointer: coarse) {',
    source.indexOf('.mndw-grid-tile__close,\n  .mndw-mobile-dashboard .mndw-grid-tile__close'),
  );
  const closeRules = [
    ruleBody('.mndw-mobile-dashboard .mndw-grid-tile__close'),
    ruleBody('.mndw-grid-tile__close,\n  .mndw-mobile-dashboard .mndw-grid-tile__close', coarse),
  ];

  for (const close of closeRules) {
    expect(rem(close, 'width')).toBe(2.75);
    // The box is the header's 2.75rem without its border; an invisible part restores the tap area.
    expect(close).toContain('height: var(--mndw-tile-action-h);');
  }

  expect(source.match(/--mndw-tile-action-h: calc\(2\.75rem - var\(--mndw-border-w\)\);/gu)).toHaveLength(2);
});

it('makes the remove buttons ignore the pointer while the removal guard is on', async () => {
  const source = await readFile(globalCss, 'utf8');
  const rule = source.match(/\.mndw-dashboard-page--removal-guard \.mndw-grid-tile__close\s*\{([^}]*)\}/u)?.[1] ?? '';

  expect(rule).toContain('pointer-events: none;');
});

const cssRuleBody = (source: string, selector: string): string => {
  const start = source.indexOf(`\n${selector} {`);

  expect(start, selector).toBeGreaterThanOrEqual(0);

  return source.slice(start, source.indexOf('}', start));
};

it('lets the dashboard scrollers reach the content area edges and moves the inset inside them', async () => {
  const source = await readFile(globalCss, 'utf8');
  const rule = (selector: string): string => cssRuleBody(source, selector);

  expect(rule(':root')).toContain('--mndw-content-inset: 1rem;');
  expect(rule('.mndw-app-shell__content')).toContain('padding: var(--mndw-content-inset);');
  // On the dashboard the content area has no padding, so the grid and mobile scrollers' bars sit on its edges.
  expect(rule('.mndw-app-shell__content:has(> .mndw-dashboard-page)')).toContain('padding: 0;');
  // The toolbar, the grid's tiles and the mobile tiles stay where the content area's padding put them.
  expect(rule('.mndw-dashboard__toolbar')).toContain('margin: var(--mndw-content-inset) var(--mndw-content-inset) 0;');
  expect(rule('.mndw-dashboard-page .mndw-grid-scroll')).toContain('overflow: auto;');
  expect(rule('.mndw-dashboard-page .mndw-grid-scroll')).toContain(
    'padding: 0 var(--mndw-content-inset) var(--mndw-content-inset);',
  );
  // GridStack places tiles from the grid's padding box, so the grid itself must not take the inset as a margin. It
  // reaches out over the scroller's padding by the tile margin GridStack publishes, so the outer tile edges meet the
  // toolbar's edges.
  expect(rule('.mndw-dashboard-page .grid-stack')).not.toContain('--mndw-content-inset');
  expect(rule('.mndw-dashboard-page .grid-stack')).toContain(
    'margin-inline: calc(-1 * var(--gs-item-margin-left, 0px)) calc(-1 * var(--gs-item-margin-right, 0px));',
  );
  expect(rule('.mndw-mobile-dashboard-scroll')).toContain('overflow-y: auto;');
  expect(rule('.mndw-mobile-dashboard-scroll')).not.toContain('padding');
  expect(rule('.mndw-mobile-dashboard')).toContain(
    'padding: 0.625rem var(--mndw-content-inset) calc(var(--mndw-content-inset) + 0.625rem);',
  );
});

it('pads the tile body with the public inset widgets use to stretch their own scroller to the tile edge', async () => {
  const source = await readFile(globalCss, 'utf8');
  const body = cssRuleBody(source, '.mndw-grid-tile__body');

  expect(body).toContain('--mndw-tile-inset: 0.5rem;');
  expect(body).toContain('padding: var(--mndw-tile-inset);');
  // A second padding or inset on the mobile tile would leave a stretched widget scroller short of the edge or past it.
  expect(cssRuleBody(source, '.mndw-mobile-tile .mndw-grid-tile__body')).not.toMatch(/padding|--mndw-tile-inset/u);
});

it('clips GridStack\'s tile surface so only the tile body scrolls and draws a bar', async () => {
  const source = await readFile(globalCss, 'utf8');

  // GridStack's surface is a native scroller the host does not attach a bar to. A fractional overflow would show a
  // second, classic bar on Windows beside the body's drawn one, so the surface clips and the body keeps scrolling.
  expect(cssRuleBody(source, '.mndw-dashboard-page .grid-stack-item-content')).toContain('overflow: hidden;');
  expect(cssRuleBody(source, '.mndw-grid-tile__body')).toContain('overflow: auto;');
});

it('keeps GridStack\'s resize handle above the tile body\'s bar without isolating the tile', async () => {
  const source = await readFile(globalCss, 'utf8');
  const barStyles = await readFile(
    resolve(dirname(globalCss), '../../../ui/src/scroll-area/scrollbar-styles.ts'),
    'utf8',
  );
  const barLayerZ = Number(barStyles.match(/\.layer \{[^}]*?z-index: (\d+);/u)?.[1]);
  const handleZ = Number(
    cssRuleBody(source, '.mndw-dashboard-page .grid-stack-item > .ui-resizable-handle').match(/z-index: (\d+);/u)?.[1],
  );

  // The handle sits on the body's bottom-right corner. Without its own z-index it paints under the body's bar layer
  // and the press there drags the thumb instead of resizing the tile.
  expect(barLayerZ).toBeGreaterThan(0);
  expect(handleZ).toBeGreaterThan(barLayerZ);
  // A stacking context on the tile would trap a widget's `position: fixed` tooltip under the tiles after it.
  expect(cssRuleBody(source, '.mndw-dashboard-page .grid-stack-item-content')).not.toContain('isolation');
});

it('sizes the host controls from the shared touch target token', async () => {
  const source = await readFile(globalCss, 'utf8');
  const srcDir = resolve(dirname(globalCss), '..');
  const toast = await readFile(join(srcDir, 'components/toast/ToastHost.svelte'), 'utf8');
  const dialog = await readFile(join(srcDir, 'components/overlay/OverlayShell.svelte'), 'utf8');
  const token = 'var(--mndw-target-min)';

  for (
    const selector of [
      '.mndw-header__menu-toggle::part(button)',
      '.mndw-header__theme-toggle::part(button)',
      '.mndw-header__logout::part(button)',
    ]
  ) {
    expect(cssRuleBody(source, selector)).toContain(`min-width: ${token};`);
  }

  expect(cssRuleBody(source, '.mndw-sidebar__link')).toContain(`min-height: ${token};`);
  expect(cssRuleBody(source, '.mndw-order-card__handle,\n.mndw-order-card__moves mndw-button')).toContain(
    `min-width: ${token};`,
  );
  expect(cssRuleBody(source, '.mndw-order-card__handle,\n.mndw-order-card__moves mndw-button')).toContain(
    `min-height: ${token};`,
  );
  expect(toast).toMatch(/\.mndw-toast__dismiss\s*\{[^}]*min-width: var\(--mndw-target-min\);/u);
  expect(dialog).toMatch(/\.mndw-overlay-dialog__close\s*\{[^}]*min-height: var\(--mndw-target-min\);/u);
  // The token is a bare `0` with a mouse, which `max()` and `calc()` reject: the whole declaration would be dropped.
  expect(`${source}${toast}${dialog}`.replace(/\/\*[\s\S]*?\*\//gu, '')).not.toMatch(
    /(?:max|calc)\([^;]*--mndw-target-min/u,
  );
});

it('makes the header bar fit a 44px button on a touch screen', async () => {
  const source = await readFile(globalCss, 'utf8');
  const coarse = source.match(/@media \(pointer: coarse\) \{\s*:root \{([^}]*)\}\s*\.mndw-header \{([^}]*)\}/u);

  // The side menu, its backdrop and the toasts take their top offset from the header height variable.
  expect(Number(coarse?.[1]?.match(/--mndw-header-height:\s*([\d.]+)rem/u)?.[1])).toBeGreaterThanOrEqual(3.25);
  expect(coarse?.[2]).toContain('min-height: var(--mndw-header-height);');
});

it('fixes the header on a phone between the side menu and the overlay layers', async () => {
  const source = await readFile(globalCss, 'utf8');
  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const toast = await readFile(join(srcDir, 'components/toast/ToastHost.svelte'), 'utf8');
  const overlay = await readFile(join(srcDir, 'components/overlay/OverlayHost.svelte'), 'utf8');
  const block = source.match(/@media \(max-width: 720px\) \{([\s\S]*?)\n\}/u)?.[1] ?? '';
  const rule = (selector: string): string => block.match(new RegExp(`\\n  ${selector} \\{([^}]*)\\}`, 'u'))?.[1] ?? '';
  const zOf = (body: string): number => Number(body.match(/z-index: (\d+);/u)?.[1]);
  const header = rule('\\.mndw-header');

  // The page itself moves when it is pulled past its edge on iOS; only a fixed header stays with the fixed menu.
  expect(header).toContain('position: fixed;');
  // No `top`: it keeps its place under a banner above the shell.
  expect(header).not.toMatch(/\btop:|inset:/u);
  // The element after it takes the room, and so does nothing in a page without a header.
  expect(rule('\\.mndw-header \\+ \\*')).toContain('margin-top: var(--mndw-header-height);');
  // The header is a stacking context now, and its tooltips are inside it: above the menu and the toasts, under the
  // dialogs and sheets.
  expect(zOf(header)).toBeGreaterThan(zOf(rule('\\.mndw-sidebar')));
  expect(zOf(header)).toBeGreaterThan(Number(toast.match(/z-index: (\d+);/u)?.[1]));
  expect(zOf(header)).toBeLessThan(Number(overlay.match(/Z_BASE = (\d+);/u)?.[1]));
});

it('hides only the word of the logo on a narrow phone', async () => {
  const source = await readFile(globalCss, 'utf8');
  const block = source.match(/@media \(max-width: 480px\) \{([\s\S]*?)\n\}/u)?.[1] ?? '';

  expect(block).toMatch(/\.mndw-header__brand > \.mndw-logo > \.mndw-logo__word\s*\{\s*display: none;/u);
  expect(block).not.toContain('__mark');
});
