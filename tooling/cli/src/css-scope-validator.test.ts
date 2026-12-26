import {describe, expect, it} from 'vitest';
import {findUnscopedCssSelectors} from './css-scope-validator.js';

describe('findUnscopedCssSelectors', () => {
  it('accepts plugin-prefixed selectors', () => {
    expect(findUnscopedCssSelectors('.sample-widget { color: red } .sample-widget h1 { color: blue }', 'sample-widget'))
      .toEqual([]);
  });

  it('accepts compounds, descendants, and child selectors under the plugin root', () => {
    const css = [
      '.sample-widget.active { color: red }',
      '.sample-widget:hover { color: red }',
      '.sample-widget[data-state="active"] { color: red }',
      '.sample-widget::before { content: "" }',
      '.sample-widget .child { color: red }',
      '.sample-widget > .child { color: red }',
    ].join('\n');

    expect(findUnscopedCssSelectors(css, 'sample-widget')).toEqual([]);
  });

  it('reports adjacent and general sibling selectors that escape the plugin root', () => {
    expect(findUnscopedCssSelectors(
      '.sample-widget + main { color: red } .sample-widget ~ * { color: blue }',
      'sample-widget',
    )).toEqual(['.sample-widget + main', '.sample-widget ~ *']);
  });

  it('reports sibling escapes after qualified plugin roots', () => {
    const css = [
      '.sample-widget.active + main { color: red }',
      '.sample-widget:hover~* { color: red }',
      '.sample-widget[data-state=active] + main { color: red }',
    ].join('\n');

    expect(findUnscopedCssSelectors(css, 'sample-widget')).toEqual([
      '.sample-widget.active + main',
      '.sample-widget:hover~*',
      '.sample-widget[data-state=active] + main',
    ]);
  });

  it('accepts sibling combinators inside the plugin root and child selectors', () => {
    const css = '.sample-widget .child + .sibling { color: red } .sample-widget > .child { color: blue }';

    expect(findUnscopedCssSelectors(css, 'sample-widget')).toEqual([]);
  });

  it('ignores escaped and nested sibling symbols inside the root compound', () => {
    const css = [
      '.sample-widget[data-state="active+pending"] { color: red }',
      '.sample-widget:not(.child + .sibling) { color: red }',
      '.sample-widget.foo\\+bar { color: red }',
    ].join('\n');

    expect(findUnscopedCssSelectors(css, 'sample-widget')).toEqual([]);
  });

  it('reports each unprefixed selector in selector lists and nested at-rules', () => {
    expect(findUnscopedCssSelectors(
      '.sample-widget, body { color: red } @media (width > 1px) { button { color: blue } }',
      'sample-widget',
    )).toEqual(['body', 'button']);
  });

  it('allows exact third-party selectors from the package allowlist', () => {
    expect(findUnscopedCssSelectors(
      '.sample-widget { color: red } .vendor-chart { color: blue }',
      'sample-widget',
      [
        '.vendor-chart',
      ],
    )).toEqual([]);
  });

  it('allows root token declarations and skips keyframe steps', () => {
    expect(findUnscopedCssSelectors(
      ':root { --sample-token: red } @keyframes pulse { from { opacity: 0 } to { opacity: 1 } }',
      'sample-widget',
    )).toEqual([]);
  });

  it('does not treat braces inside custom property values as selectors', () => {
    expect(findUnscopedCssSelectors('.sample-widget { --payload: { color: red; }; }', 'sample-widget')).toEqual([]);
  });
});

describe('findUnscopedCssSelectors host tile attributes', () => {
  it('accepts host tile attributes ahead of a selector under the plugin root', () => {
    const css = [
      '[data-mndw-tile-height=\'short\'] .sample-widget .note { display: none }',
      '[data-mndw-tile-width="narrow"] .sample-widget { padding: 0 }',
      '[data-mndw-tile-layout=mobile] .sample-widget > .row { flex-wrap: wrap }',
      '[data-mndw-tile-height][data-mndw-tile-width=wide] .sample-widget:hover { color: red }',
    ].join('\n');

    expect(findUnscopedCssSelectors(css, 'sample-widget')).toEqual([]);
  });

  it('reports a host tile attribute whose tail is outside the plugin root', () => {
    expect(findUnscopedCssSelectors(
      '[data-mndw-tile-height=\'short\'] p { color: red } [data-mndw-tile-width=narrow] > .sample-widget { color: red }',
      'sample-widget',
    )).toEqual(['[data-mndw-tile-height=\'short\'] p', '[data-mndw-tile-width=narrow] > .sample-widget']);
  });

  it('reports a host tile attribute value that holds an escaped quote', () => {
    const selectors = [
      '[data-mndw-tile-width="a\\"] .sample-widget "] p',
      '[data-mndw-tile-width=\'a\\\'] .sample-widget \'] p',
      '[data-mndw-tile-width="a\\"] .sample-widget["x"] "] p',
    ];

    expect(
      findUnscopedCssSelectors(selectors.map((selector) => `${selector} { color: red }`).join('\n'), 'sample-widget'),
    )
      .toEqual(selectors);
  });

  it('reports other data-mndw attributes ahead of the plugin root', () => {
    expect(findUnscopedCssSelectors(
      '[data-mndw-theme=dark] .sample-widget { color: red } [data-mndw-tile-size=narrow] .sample-widget { color: red }',
      'sample-widget',
    )).toEqual(['[data-mndw-theme=dark] .sample-widget', '[data-mndw-tile-size=narrow] .sample-widget']);
  });
});
