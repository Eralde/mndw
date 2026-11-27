import {readFileSync} from 'node:fs';
import {extname, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {collectFiles, isExcluded, lineNumberAt, stripComments} from './audit-px.mjs';

// Roots and reported paths are relative to the repository, not to the directory the audit is started from: the
// Vitest run starts in a workspace package.
const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../..');

export const ROLES = ['heading-1', 'heading-2', 'heading-3', 'body', 'caption', 'micro', 'metric'];

export const EXCEPTION_KINDS = ['icon', 'adaptive-metric', 'svg-scaled'];

const DEFAULT_ROOTS = [
  'frontend/ui/src',
  'frontend/host/src',
  'plugins/builtin',
  'plugins/examples',
  'tooling/cli/templates',
].map((root) => resolve(REPO_ROOT, root));

// Path prefixes whose violations are counted, not failed. Each migration task removes the prefix it finishes.
const PENDING = [
  'plugins/builtin/mws-page',
  'plugins/builtin/system-log-page',
  'plugins/builtin/terminal-page',
  'plugins/examples',
  'tooling/cli/templates',
];

const EXTENSIONS = new Set(['.css', '.scss', '.svelte', '.vue', '.html', '.ts']);

const PROPERTY_NAMES = {fontSize: 'font-size', fontWeight: 'font-weight', lineHeight: 'line-height', font: 'font'};

const OLD_TOKEN = /--mndw-(?:text-(?:xs|sm|md|lg)|leading)(?![\w-])/gu;
// A trailing `${` marks a token built in a template literal; it names no role yet.
const TYPE_TOKEN = /--mndw-type-[a-z0-9-]*(\$\{)?/gu;
const MARKER = /type-exception:\s*([\w-]*)/u;
const COMMENT_SPAN = /\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/gu;
const LIT_TAG = /(?:^|[^\w$])(?:css|svg|html)$/u;

// Declaration forms. Each has the property in a group and the value in the groups after it.
const CSS_DECLARATION = /(?<![\w$-])(font-size|font-weight|line-height|font)\s*:\s*([^;}\n"'`]*)/gu;
// Markup attributes, including Vue's `:font-size`; `style:font-size` is the Svelte directive below.
const ATTRIBUTE =
  /(?<![\w$:.-])(?::|v-bind:)?(font-size|font-weight|line-height)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/gu;
const ANGULAR_BINDING =
  /\[(?:attr|style)\.(font-size|font-weight|line-height|font)(?:\.\w+)?\]\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
const QUOTED_KEY = /(['"])(font-size|font-weight|line-height|font)(?:\.\w+)?\1\s*:\s*([^,;}\n]*)/gu;
const STYLE_DIRECTIVE =
  /(?<![\w$-])style:(font-size|font-weight|line-height|font)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\}))?/gu;
const CALL =
  /\.(?:attr|style|setAttribute|setProperty)\(\s*(['"`])(font-size|font-weight|line-height|font)\1\s*,\s*/gu;
const ASSIGNMENT = /\.(fontSize|fontWeight|lineHeight|font)\s*=(?!=)\s*([^;\n]*)/gu;
const OBJECT_KEY = /(?<![\w$.'"`-])(fontSize|fontWeight|lineHeight)\s*:\s*([^,;}\n]*)/gu;

// A statement of a font run: `font-*`, `line-height` and their camelCase forms.
const FONT_STATEMENT = /^\s*(?:font(?:-[a-z-]+|[A-Z]\w*)?|line-height|lineHeight)\s*:/u;

const ALLOWED = {
  font: (value) => value === 'inherit' || ROLES.some((role) => value === `var(--mndw-type-${role})`),
  'font-size': (value) => value === 'inherit' || value === '0',
  'font-weight': (value) =>
    ['inherit', 'normal', 'var(--mndw-weight-normal)', 'var(--mndw-weight-semibold)'].includes(value),
  'line-height': (value) => value === 'inherit' || value === '0',
};

const normalizeValue = (raw) =>
  raw.trim().replace(/\s*!important$/u, '').replace(/^(['"`])(.*)\1$/u, '$2').trim();

// Reads a call argument up to the comma or closing parenthesis that ends it.
const readArgument = (source, start) => {
  let depth = 0;
  let index = start;

  while (index < source.length) {
    const character = source[index];

    if (character === '(' || character === '[' || character === '{') {
      depth += 1;
    } else if (character === ')' || character === ']' || character === '}') {
      if (depth === 0) {
        break;
      }
      depth -= 1;
    } else if ((character === ',' && depth === 0) || character === '\n') {
      break;
    }
    index += 1;
  }

  return source.slice(start, index);
};

const TS_TYPE_SOURCE = '(?:number|string|boolean|undefined|null)(?:\\s*\\|\\s*(?:number|string|boolean|undefined|null))*';
const TS_TYPE = new RegExp(`^${TS_TYPE_SOURCE}$`, 'u');
// A type that a parameter list continues after: `(lineHeight: number): void`, `(lineHeight: number = 20)`. `OBJECT_KEY`
// reads the value to the next `,`, so such a type arrives with the rest of the signature behind it. `=>` and `==`
// are not defaults.
const TS_PARAMETER_TYPE = new RegExp(`^${TS_TYPE_SOURCE}\\s*(?:\\)|=(?![=>]))`, 'u');

const matchingBrace = (source, open) => {
  let depth = 0;

  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
};

// `const {fontSize: size} = …` reads a property; it declares nothing. Only the innermost enclosing brace counts:
// `const {style = {fontSize: 9}} = props` declares a style object inside the pattern, and a nested rename read
// (`{a: {fontSize: s}} = x`) is flagged rather than letting that default through.
const isDestructuringKey = (source, index) => {
  let depth = 0;

  for (let position = index - 1; position >= 0; position -= 1) {
    if (source[position] === '}') {
      depth += 1;
    } else if (source[position] === '{') {
      if (depth > 0) {
        depth -= 1;
        continue;
      }

      const close = matchingBrace(source, position);

      return close !== -1 && /^\s*=(?![=>])/u.test(source.slice(close + 1, close + 8));
    }
  }

  return false;
};

const declarations = (source) => {
  const found = [];
  const push = (index, property, raw) => {
    const value = normalizeValue(raw);

    // `font: string | null` in a type annotation; no CSS value reads like this.
    if (!TS_TYPE.test(value)) {
      found.push({index, property, raw, value});
    }
  };

  for (const match of source.matchAll(CSS_DECLARATION)) {
    push(match.index, match[1], match[2]);
  }

  for (const match of source.matchAll(ATTRIBUTE)) {
    push(match.index, match[1], match[2] ?? match[3] ?? match[4]);
  }

  for (const match of source.matchAll(ANGULAR_BINDING)) {
    push(match.index, match[1], match[2] ?? match[3]);
  }

  for (const match of source.matchAll(STYLE_DIRECTIVE)) {
    push(match.index, match[1], match[2] ?? match[3] ?? match[4] ?? '{variable}');
  }

  for (const match of source.matchAll(QUOTED_KEY)) {
    push(match.index, match[2], match[3]);
  }

  for (const match of source.matchAll(CALL)) {
    push(match.index, match[2], readArgument(source, match.index + match[0].length));
  }

  for (const match of source.matchAll(ASSIGNMENT)) {
    push(match.index, PROPERTY_NAMES[match[1]], match[2]);
  }

  for (const match of source.matchAll(OBJECT_KEY)) {
    const value = match[2].trim();

    if (!TS_TYPE.test(value) && !TS_PARAMETER_TYPE.test(value) && !isDestructuringKey(source, match.index)) {
      push(match.index, PROPERTY_NAMES[match[1]], match[2]);
    }
  }

  return found.sort((left, right) => left.index - right.index);
};

const isKnownTypeToken = (match) => {
  const name = match[0].slice('--mndw-type-'.length);

  return match[1] !== undefined
    || ROLES.some((role) => {
      return name === role || ['size', 'line-height', 'weight'].some((part) => name === `${role}-${part}`);
    });
};

const hasBadToken = (value) => {
  OLD_TOKEN.lastIndex = 0;
  const old = OLD_TOKEN.test(value);

  return old || [...value.matchAll(TYPE_TOKEN)].some((match) => !isKnownTypeToken(match));
};

// A declaration a marker can excuse: not allowed and not an always-rejected token. `font: var(--mndw-type-${role})`
// builds only the role name, which cannot be checked here; in `font-size` and the other longhands a built token is
// a part token and needs a marker like any other.
const isExcusable = ({property, value}) => {
  const builtRole = property === 'font' && /--mndw-type-[a-z0-9-]*\$\{/u.test(value);

  return !hasBadToken(value) && !builtRole && !ALLOWED[property](value);
};

// Ranges of Lit templates (`css`, `svg` and `html` tagged backtick strings). `stripComments` takes every backtick
// string for a string and leaves the comments in it; in a Lit template those comments are real, so a marker there
// counts. The scan follows the same quoting rules as `stripComments`, so both agree on where a string starts.
const litTemplateRanges = (source) => {
  const ranges = [];
  let quote = null;
  let escaped = false;
  let start = -1;
  let index = 0;

  const skipTo = (terminator) => {
    const end = source.indexOf(terminator, index);

    index = end === -1 ? source.length : end + terminator.length;
  };

  while (index < source.length) {
    const character = source[index];

    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        if (start !== -1) {
          ranges.push([start, index]);
        }

        quote = null;
        start = -1;
      }
      index += 1;
    } else if (character === '"' || character === '\'' || character === '`') {
      quote = character;
      start = character === '`' && LIT_TAG.test(source.slice(Math.max(0, index - 4), index)) ? index : -1;
      index += 1;
    } else if (character === '/' && source[index + 1] === '/') {
      skipTo('\n');
    } else if (character === '/' && source[index + 1] === '*') {
      skipTo('*/');
    } else if (source.startsWith('<!--', index)) {
      skipTo('-->');
    } else {
      index += 1;
    }
  }

  if (start !== -1) {
    ranges.push([start, source.length]);
  }

  return ranges;
};

const parenthesisBalance = (text) =>
  [...text].reduce((depth, character) => depth + (character === '(' ? 1 : character === ')' ? -1 : 0), 0);

// The last line of the start tag that opens on `first` (`first` itself when the tag closes there). dprint puts every
// attribute of an element on its own line, and a comment cannot sit inside a start tag, so one marker above the tag
// has to cover its attributes. A `>` inside quotes, `{…}` or an arrow `=>` does not close the tag.
const tagEndLine = (cleanedLines, first) => {
  // Only a line that begins with `<name` opens a tag; a `<b` inside a string must not stretch the marker.
  if (!/^\s*<[A-Za-z]/u.test(cleanedLines[first - 1])) {
    return first;
  }

  let inTag = false;
  let quote = null;
  let braces = 0;

  for (let line = first; line <= cleanedLines.length; line += 1) {
    const text = cleanedLines[line - 1];

    for (let index = 0; index < text.length; index += 1) {
      const character = text[index];

      if (!inTag) {
        inTag = character === '<' && /[A-Za-z]/u.test(text[index + 1] ?? '');
      } else if (quote !== null) {
        quote = character === quote ? null : quote;
      } else if (character === '"' || character === '\'' || character === '`') {
        quote = character;
      } else if (character === '{') {
        braces += 1;
      } else if (character === '}') {
        braces = Math.max(0, braces - 1);
      } else if (character === '>' && braces === 0 && text[index - 1] !== '=') {
        inTag = false;
      }
    }

    if (!inTag) {
      return line;
    }
  }

  return first;
};

// Lines a marker covers: the marked line (or the next one, when the marker stands alone), through the end of the
// start tag it opens, then every following line made only of font declarations (`hudochenkov/order` puts
// `font-style`, `font-variant` and `font-family` between `font-size` and `line-height`, so those must not end the
// run). A value whose parenthesis is still open on the marked line continues over the following lines.
const coveredLines = (cleanedLines, markerLine, openDepthByLine) => {
  const covered = new Set();
  const first = openDepthByLine.has(markerLine) ? markerLine : markerLine + 1;

  // A marker over a blank line or the end of the file covers nothing; it must not reach a later declaration.
  if (first > cleanedLines.length || cleanedLines[first - 1].trim() === '') {
    return covered;
  }

  const last = tagEndLine(cleanedLines, first);
  let depth = openDepthByLine.get(first) ?? 0;

  for (let line = first; line <= last; line += 1) {
    covered.add(line);
  }

  for (let line = last + 1; line <= cleanedLines.length; line += 1) {
    const text = cleanedLines[line - 1];
    const isFontRun = text.trim() !== '' && text.split(';').every((statement) => {
      return statement.trim() === '' || FONT_STATEMENT.test(statement);
    });

    if (depth <= 0 && !isFontRun) {
      break;
    }

    covered.add(line);
    depth += parenthesisBalance(text);
  }

  return covered;
};

const isInPending = (file, prefix) => file === prefix || file.startsWith(`${prefix}/`);

const pendingPrefixOf = (file, pending) => {
  const matches = pending.filter((prefix) => isInPending(file, prefix));

  return matches.length === 0 ? null : matches.reduce((best, prefix) => prefix.length > best.length ? prefix : best);
};

const auditSource = (file, raw) => {
  const violations = [];
  const cleaned = stripComments(raw);
  const cleanedLines = cleaned.split('\n');
  const found = declarations(cleaned).map((declaration) => {
    return {...declaration, line: lineNumberAt(cleaned, declaration.index)};
  });
  const openDepthByLine = new Map();
  const covered = new Set();

  for (const {line, raw: value} of found) {
    openDepthByLine.set(line, Math.max(openDepthByLine.get(line) ?? 0, parenthesisBalance(value)));
  }

  const litRanges = litTemplateRanges(raw);
  const commentSpans = [...raw.matchAll(COMMENT_SPAN)].map((span) => [span.index, span.index + span[0].length]);
  const within = (ranges, position) => ranges.some(([from, to]) => from <= position && position < to);
  let lineStart = 0;

  raw.split('\n').forEach((text, offset) => {
    const marker = MARKER.exec(text);
    const start = lineStart;

    lineStart += text.length + 1;

    // A marker counts inside a comment that `stripComments` blanked, or inside a comment of a Lit template, which it
    // leaves as text. A marker in any other string literal means nothing.
    const position = start + (marker?.index ?? 0);
    const inComment = marker !== null && (
      cleanedLines[offset].slice(marker.index, marker.index + 14).trim() === ''
      || (within(commentSpans, position) && within(litRanges, position))
    );

    if (!inComment) {
      return;
    }

    if (!EXCEPTION_KINDS.includes(marker[1])) {
      violations.push({
        file,
        line: offset + 1,
        message: `unknown type-exception kind "${marker[1]}" (use ${EXCEPTION_KINDS.join(', ')})`,
      });

      return;
    }

    const lines = coveredLines(cleanedLines, offset + 1, openDepthByLine);

    if (!found.some((declaration) => lines.has(declaration.line) && isExcusable(declaration))) {
      violations.push({file, line: offset + 1, message: 'type-exception marker covers no font declaration'});
    }

    for (const line of lines) {
      covered.add(line);
    }
  });

  for (const match of cleaned.matchAll(OLD_TOKEN)) {
    violations.push({
      file,
      line: lineNumberAt(cleaned, match.index),
      message: `${match[0]} is removed; use a --mndw-type-<role> token`,
    });
  }

  for (const match of cleaned.matchAll(TYPE_TOKEN)) {
    if (!isKnownTypeToken(match)) {
      violations.push({
        file,
        line: lineNumberAt(cleaned, match.index),
        message: `${match[0]} is not a typography role (${ROLES.join(', ')})`,
      });
    }
  }

  for (const declaration of found) {
    if (isExcusable(declaration) && !covered.has(declaration.line)) {
      violations.push({
        file,
        line: declaration.line,
        message: `${declaration.property}: ${declaration.value} is outside the typography roles; `
          + 'use a role or mark an exception',
      });
    }
  }

  return violations;
};

// `base` is the directory reported paths and pending prefixes are relative to.
export const auditType = ({roots = DEFAULT_ROOTS, pending = PENDING, base = REPO_ROOT} = {}) => {
  const violations = [];
  const pendingByPrefix = {};
  let pendingViolations = 0;

  for (const file of roots.flatMap((root) => collectFiles(root))) {
    const path = relative(base, file).replaceAll('\\', '/');

    if (isExcluded(file) || path.split('/').includes('node_modules') || !EXTENSIONS.has(extname(file))) {
      continue;
    }

    let source;

    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    const prefix = pendingPrefixOf(path, pending);

    for (const violation of auditSource(path, source)) {
      if (prefix === null) {
        violations.push(violation);
      } else {
        pendingViolations += 1;
        pendingByPrefix[prefix] = (pendingByPrefix[prefix] ?? 0) + 1;
      }
    }
  }

  violations.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);

  return {violations, pendingViolations, pendingByPrefix};
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = auditType();

  for (const violation of result.violations) {
    console.error(`${violation.file}:${violation.line} ${violation.message}`);
  }

  const breakdown = Object.entries(result.pendingByPrefix).map(([prefix, count]) => `${prefix}: ${count}`).join(', ');
  const summary = `${result.violations.length} violations, ${result.pendingViolations} pending (${breakdown})`;

  console.log(`type audit: ${summary}`);
  process.exitCode = result.violations.length === 0 ? 0 : 1;
}
