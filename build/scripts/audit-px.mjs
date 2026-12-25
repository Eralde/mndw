import {readdirSync, readFileSync, statSync} from 'node:fs';
import {relative, resolve} from 'node:path';

import {isMainModule} from '../lib/is-main-module.mjs';

const DEFAULT_ROOTS = [
  'frontend/host/src',
  'frontend/ui/src',
  'plugins/builtin',
  'plugins/examples',
  'build/palette/playground',
  'tooling/cli/templates',
  'build/palette/src/scale.ts',
  'frontend/sdk/src/tokens.css',
];

const TEST_FILE = /(?:\.test|\.spec)\.[^/]+$/u;
const NUMERIC_PX = /(?<![A-Za-z0-9_])(?:\d+(?:\.\d+)?|\.\d+)px\b/gu;
const TEMPLATE_PX = /\$\{[^}]*\}px\b/gu;
const CONCAT_PX = /(['"])px\1/gu;

const normalize = (value) => value.replaceAll('\\', '/');

const repoPath = (file) => normalize(relative(process.cwd(), file));

const hasSuffix = (file, suffix) => file === suffix || file.endsWith(`/${suffix}`);

export const collectFiles = (root) => {
  const absoluteRoot = resolve(root);
  if (!statSync(absoluteRoot).isDirectory()) {
    return [absoluteRoot];
  }

  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      if (entry.name === '.nocommit') {
        continue;
      }
      const file = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else {
        files.push(file);
      }
    }
  };
  visit(absoluteRoot);
  return files;
};

export const isExcluded = (file) => {
  const normalized = repoPath(file);

  const segments = normalized.split('/');

  return segments.includes('.nocommit')
    || segments.includes('dist')
    || segments.includes('node_modules')
    || TEST_FILE.test(normalized)
    || normalized.includes('/e2e/fixtures/');
};

export const stripComments = (source) => {
  let output = '';
  let quote = null;
  let escaped = false;
  let index = 0;

  while (index < source.length) {
    const character = source[index];
    const next = source[index + 1];

    if (quote !== null) {
      output += character;
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      index += 1;
      continue;
    }

    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      output += character;
      index += 1;
      continue;
    }

    if (character === '/' && next === '/') {
      output += '  ';
      index += 2;
      while (index < source.length && source[index] !== '\n') {
        output += ' ';
        index += 1;
      }
      continue;
    }

    if (character === '/' && next === '*') {
      output += '  ';
      index += 2;
      while (index < source.length) {
        if (source[index] === '*' && source[index + 1] === '/') {
          output += '  ';
          index += 2;
          break;
        }
        output += source[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
      continue;
    }

    if (source.startsWith('<!--', index)) {
      output += '    ';
      index += 4;
      while (index < source.length) {
        if (source.startsWith('-->', index)) {
          output += '   ';
          index += 3;
          break;
        }
        output += source[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
      continue;
    }

    output += character;
    index += 1;
  }

  return output;
};

export const lineNumberAt = (source, index) => source.slice(0, index).split('\n').length;

const lineAt = (source, index) => {
  const start = source.lastIndexOf('\n', index - 1) + 1;
  const end = source.indexOf('\n', index);

  return source.slice(start, end === -1 ? source.length : end).trim();
};

const declarationAt = (source, index) => {
  const start = Math.max(
    source.lastIndexOf(';', index - 1),
    source.lastIndexOf('{', index - 1),
    source.lastIndexOf('}', index - 1),
    source.lastIndexOf('\n', index - 1),
  ) + 1;

  const endCandidates = [source.indexOf(';', index), source.indexOf('}', index), source.indexOf('\n', index)]
    .filter((value) => value >= 0);

  const end = endCandidates.length === 0 ? source.length : Math.min(...endCandidates);
  const declaration = source.slice(start, end);
  const property = /(?:^|[\s{])([-_a-zA-Z][-_a-zA-Z0-9]*)\s*:/u.exec(declaration)?.[1]?.toLowerCase() ?? '';

  return {declaration, property};
};

// A px is allowed only in the at-rule header (`@media (max-width: 720px)`), never in the block body.
const isInsideAtRule = (source, index) => {
  const header = [...source.slice(0, index).matchAll(/@(?:media|container)\b/gu)].at(-1);
  if (header === undefined || /[{};]/u.test(source.slice(header.index, index))) {
    return false;
  }
  const end = source.indexOf('{', index);

  return /(?:min|max)-width\s*[:(]/u.test(source.slice(header.index, end === -1 ? source.length : end));
};

const isBorderWidth = (property) => property === 'border' ||
  property === 'outline' ||
  property === 'outline-width' ||
  property === 'outline-offset' ||
  property === 'borderwidth' ||
  property === 'outlinewidth' ||
  (property.startsWith('border-') && !property.includes('radius') && !property.endsWith('color'));

const isShadow = (property, declaration) => property === 'box-shadow' ||
  property === 'text-shadow' ||
  (property === 'filter' && declaration.includes('drop-shadow('));

const isTokenException = (file, line) => {
  if (hasSuffix(file, 'build/palette/src/scale.ts')) {
    return line.includes('border:') || line.includes('shadow1:') || line.includes('shadow2:');
  }
  if (hasSuffix(file, 'frontend/sdk/src/tokens.css')) {
    return /--mndw-(?:border-w|focus-w|shadow-1|shadow-2):/u.test(line);
  }
  return false;
};

// Built-in plugin literals kept as exceptions by owner decision 2026-11-27 (no style changes there for now).
const BUILTIN_PLUGIN_EXCEPTIONS = [
  ['plugins/builtin/ports-widget/src/components/PortColumn.svelte', /^(?:padding|gap): 2px;$/u],
  [
    'plugins/builtin/ports-widget/src/components/PortColumn.svelte',
    /^height: calc\(2 \* var\(--mndw-type-caption-line-height\) \+ 4px\);$/u,
  ],
  ['plugins/builtin/ports-widget/src/components/PortColumn.svelte', /^(?:top|right): 3px;$/u],
  [
    'plugins/builtin/mws-page/src/components/clients-table/clients-table.component.html',
    /^min-width="900px"$/u,
  ],
  [
    'plugins/builtin/mws-page/src/components/nodes-table/nodes-table.component.html',
    /^min-width="960px"$/u,
  ],
  ['plugins/builtin/mws-page/src/components/clients-table/clients-table.component.ts', /^width: '300px',$/u],
  ['plugins/builtin/mws-page/src/components/nodes-table/nodes-table.component.ts', /^width: '300px',$/u],
  [
    'plugins/builtin/device-info-widget/src/services/clipboard.ts',
    /^textarea\.style\.(?:top|left) = '-9999px';$/u,
  ],
];

const isBuiltinPluginException = (file, line) =>
  BUILTIN_PLUGIN_EXCEPTIONS.some(([suffix, test]) => hasSuffix(file, suffix) && test.test(line));

// The `{…}` block the declaration at `index` sits in, without its braces.
const enclosingBlock = (source, index) => {
  let depth = 0;
  let start = index - 1;
  while (start >= 0 && !(source[start] === '{' && depth === 0)) {
    depth += source[start] === '}' ? 1 : source[start] === '{' ? -1 : 0;
    start -= 1;
  }
  depth = 0;
  let end = index;
  while (end < source.length && !(source[end] === '}' && depth === 0)) {
    depth += source[end] === '{' ? 1 : source[end] === '}' ? -1 : 0;
    end += 1;
  }

  return source.slice(start + 1, end);
};

// The visually-hidden pattern: a 1px box, optionally pulled in by -1px, clipped away.
const isVisuallyHidden = (source, index, declaration) => {
  if (
    !/^\s*(?:(?:width|height|inline-size|block-size)\s*:\s*1px|margin\s*:\s*-1px)\s*$/u.test(declaration)
  ) {
    return false;
  }
  const block = enclosingBlock(source, index);

  return /(?:^|[\s;{])position\s*:\s*absolute\b/u.test(block) && /(?:^|[\s;{])clip(?:-path)?\s*:/u.test(block);
};

// Positions computed at runtime: `el.style.left = `${x}px`` and `translateX(${dx}px)`.
const isRuntimeTemplateGeometry = (source, index, occurrence) => {
  if (!occurrence.startsWith('${')) {
    return false;
  }
  const before = source.slice(source.lastIndexOf('\n', index - 1) + 1, index);

  return /\.style\.(?:left|top|right|bottom|transform)\s*=[^=]*$/u.test(before)
    || /translate[XY]?\([^)]*$/u.test(before);
};

const isRuntimeGeometry = (file, declaration, line, occurrence) => {
  if (hasSuffix(file, 'frontend/ui/src/position/position.ts')) {
    return occurrence.startsWith('${') || declaration.includes('calc(') || declaration.includes('min(') || /\d(?:vw|vh|vmin|vmax)\b/u.test(declaration);
  }
  if (hasSuffix(file, 'frontend/ui/src/select/select-popover.ts')) {
    return /style\.(?:minWidth|maxHeight|maxWidth)/u.test(line);
  }
  if (hasSuffix(file, 'frontend/ui/src/textarea/textarea.ts')) {
    return /style\.height/u.test(line);
  }
  // The dashboard resize room is the scroller's computed padding plus a measured distance in CSS pixels.
  if (hasSuffix(file, 'frontend/host/src/dashboard/resize-edge-scroll.ts')) {
    return /style\.paddingBottom\b/u.test(line);
  }
  // The bar core writes runtime lengths: `px()` formats the thumb sizes and transforms, the layer's `--_mndw-sb-*`
  // properties and the host-size it reads back. Nothing else in the file may use a literal or template px.
  if (hasSuffix(file, 'frontend/ui/src/scroll-area/scrollbar-core.ts')) {
    return /^const px = \(value: number\): string => `\$\{Math\.round\(value \* 100\) \/ 100\}px`;/u.test(line.trim());
  }
  // The throwaway probe that asks the engine where sticky boxes pin in a padded scroller.
  if (hasSuffix(file, 'frontend/ui/src/scroll-area/sticky-base.ts')) {
    return /\$\{PROBE_[A-Z_]+(?: \* \d+)?\}px/u.test(occurrence);
  }
  if (hasSuffix(file, 'frontend/ui/src/table/table.ts')) {
    return /style="height:|style\.height/u.test(line);
  }

  if (hasSuffix(file, 'frontend/ui/src/charts/sparkline.ts') || hasSuffix(file, 'frontend/ui/src/charts/chart-frame.ts')) {
    return occurrence.includes('.left') || occurrence.includes('.top');
  }

  if (hasSuffix(file, 'frontend/host/src/components/overlay/OverlayHost.svelte')) {
    return /(?:top|left).*\$\{|\$\{.*(?:top|left)/u.test(declaration);
  }

  // The reorder copy takes the measured width of the row it copies, and the drop line the measured width of its place.
  if (hasSuffix(file, 'frontend/ui/src/reorder/drag-layer.ts')) {
    return occurrence.startsWith('${') && /\.style\.width\s*(?:\|\|)?=/u.test(line);
  }

  // The test layout helper spaces the fake rows by the gap its caller passes as a number.
  if (hasSuffix(file, 'frontend/ui/src/testing/reorder.ts')) {
    return occurrence === '${gap}px' && /\.style\.rowGap\s*=/u.test(line);
  }

  if (hasSuffix(file, 'frontend/host/src/layout/breakpoint.ts')) {
    return line.includes('MOBILE_BREAKPOINT_PX') || line.includes("'px'") || line.includes('"px"');
  }

  return false;
};

// `var(--x, 0px)`: a zero fallback keeps its unit because a unitless 0 makes the surrounding `calc()` invalid.
const isZeroVarFallback = (source, index, occurrence) =>
  /^(?:0+(?:\.0+)?|\.0+)px$/u.test(occurrence)
  && /var\(\s*--[-\w]+\s*,\s*$/u.test(source.slice(source.lastIndexOf('\n', index - 1) + 1, index))
  && /^\s*\)/u.test(source.slice(index + occurrence.length));

const isZeroLengthFunctionArgument = (source, index, occurrence) => {
  if (!/^(?:0+(?:\.0+)?|\.0+)px$/u.test(occurrence)) {
    return false;
  }

  const functions = [...source.slice(0, index).matchAll(/\b(?:max|min|clamp)\s*\(/gu)].reverse();
  for (const match of functions) {
    const open = match.index + match[0].lastIndexOf('(');
    let depth = 0;
    let argumentStart = open + 1;
    let closed = false;

    for (let cursor = open + 1; cursor < index; cursor += 1) {
      if (source[cursor] === '(') {
        depth += 1;
      } else if (source[cursor] === ')') {
        if (depth === 0) {
          closed = true;
          break;
        }
        depth -= 1;
      } else if (source[cursor] === ',' && depth === 0) {
        argumentStart = cursor + 1;
      }
    }

    if (closed || depth !== 0 || source.slice(argumentStart, index).trim() !== '') {
      continue;
    }
    if (/^\s*(?:,|\))/u.test(source.slice(index + occurrence.length))) {
      return true;
    }
  }

  return false;
};

const isZeroLengthTokenValue = (declaration, property, occurrence) => {
  if (!/^(?:0+(?:\.0+)?|\.0+)px$/u.test(occurrence)) {
    return false;
  }

  const escapedOccurrence = occurrence.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  if (property.startsWith('--')) {
    return new RegExp(`^\\s*--[-\\w]+\\s*:\\s*${escapedOccurrence}\\s*$`, 'u').test(declaration);
  }

  return property === 'targetmin'
    && new RegExp(`^\\s*targetMin\\s*:\\s*(['"])${escapedOccurrence}\\1\\s*,?\\s*$`, 'u').test(declaration);
};

// A zero keeps its unit because unitless zero makes mixed-unit max()/min()/clamp() and calc() expressions invalid.
const isZeroLengthException = (source, index, occurrence, declaration, property) =>
  isZeroLengthFunctionArgument(source, index, occurrence)
  || isZeroLengthTokenValue(declaration, property, occurrence);

export const classify = (file, source, index, occurrence) => {
  const {declaration, property} = declarationAt(source, index);
  const line = lineAt(source, index);
  if (isTokenException(file, line) || isBuiltinPluginException(file, line)) {
    return null;
  }
  if (isBorderWidth(property)) {
    return null;
  }
  if (/\b(?:borderWidth|outlineWidth)\s*=/u.test(line)) {
    return null;
  }
  if (isShadow(property, declaration)) {
    return null;
  }
  if (isInsideAtRule(source, index)) {
    return null;
  }
  if (/\d(?:vw|vh|vmin|vmax)\b/u.test(declaration)) {
    return null;
  }
  if (isZeroVarFallback(source, index, occurrence)) {
    return null;
  }
  if (isZeroLengthException(source, index, occurrence, declaration, property)) {
    return null;
  }
  if (isVisuallyHidden(source, index, declaration)) {
    return null;
  }
  if (isRuntimeTemplateGeometry(source, index, occurrence)) {
    return null;
  }
  if (isRuntimeGeometry(file, declaration, line, occurrence)) {
    return null;
  }
  return `unclassified ${occurrence} in ${property || 'unknown declaration'}`;
};

export const occurrences = (source) => {
  const found = [];
  for (const expression of [NUMERIC_PX, TEMPLATE_PX, CONCAT_PX]) {
    expression.lastIndex = 0;
    for (const match of source.matchAll(expression)) {
      found.push({index: match.index, text: match[0]});
    }
  }
  return found.sort((left, right) => left.index - right.index).filter((entry, index, all) => index === 0 || entry.index !== all[index - 1].index);
};

export const auditPx = ({roots = DEFAULT_ROOTS} = {}) => {
  const violations = [];
  const files = roots.flatMap((root) => collectFiles(root));
  for (const file of files) {
    if (isExcluded(file)) {
      continue;
    }
    let source;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (source.includes('\0')) {
      continue;
    }
    const cleaned = stripComments(source);
    for (const {index, text} of occurrences(cleaned)) {
      const reason = classify(repoPath(file), cleaned, index, text);
      if (reason !== null) {
        violations.push({path: repoPath(file), line: lineNumberAt(cleaned, index), reason});
      }
    }
  }
  return {violations};
};

if (isMainModule(import.meta.url, process.argv[1])) {
  const result = auditPx({roots: process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_ROOTS});
  for (const violation of result.violations) {
    console.error(`${violation.path}:${violation.line}: ${violation.reason}`);
  }
  process.exitCode = result.violations.length === 0 ? 0 : 1;
}
