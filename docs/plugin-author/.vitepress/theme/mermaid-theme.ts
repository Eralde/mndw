import type {MermaidConfig} from 'mermaid';

// Mermaid parses the colors itself and knows neither `var()` nor `color-mix()`.
const resolveColor = (doc: Document, cssValue: string): string => {
  const probe = doc.createElement('span');

  probe.style.color = cssValue;

  doc.body.appendChild(probe);

  const resolved = getComputedStyle(probe).color;

  probe.remove();

  const context = doc.createElement('canvas').getContext('2d');

  if (context === null) {
    return resolved;
  }

  context.fillStyle = resolved;

  return context.fillStyle;
};

/**
 * Colors for a diagram from the site colors of the moment, so the diagram follows the light and the dark theme of
 * the site. Call it when the theme is already switched.
 */
export function mermaidTheme(doc: Document): MermaidConfig {
  const color = (name: string): string => resolveColor(doc, `var(${name})`);
  const text = color('--vp-c-text-1');
  const line = color('--vp-c-text-2');
  const brand = color('--vp-c-brand-1');
  const node = color('--vp-c-brand-soft');
  const surface = color('--vp-c-bg-alt');
  const divider = color('--vp-c-divider');
  const background = color('--vp-c-bg');

  return {
    theme: 'base',
    themeVariables: {
      darkMode: doc.documentElement.classList.contains('dark'),
      fontFamily: getComputedStyle(doc.body).fontFamily,
      background,
      textColor: text,
      titleColor: text,
      primaryColor: node,
      primaryTextColor: text,
      primaryBorderColor: brand,
      secondaryColor: surface,
      secondaryTextColor: text,
      secondaryBorderColor: divider,
      tertiaryColor: surface,
      tertiaryTextColor: text,
      tertiaryBorderColor: divider,
      lineColor: line,
      noteBkgColor: surface,
      noteTextColor: text,
      noteBorderColor: divider,
      edgeLabelBackground: background,
      clusterBkg: surface,
      clusterBorder: divider,
      actorBkg: node,
      actorBorder: brand,
      actorTextColor: text,
      actorLineColor: line,
      signalColor: line,
      signalTextColor: text,
      labelBoxBkgColor: surface,
      labelBoxBorderColor: divider,
      labelTextColor: text,
      loopTextColor: text,
      activationBkgColor: node,
      activationBorderColor: brand,
      sequenceNumberColor: background,
    },
  };
}
