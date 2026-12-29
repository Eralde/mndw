import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {basename, dirname, extname, isAbsolute, join, relative, resolve, sep} from 'node:path';

import type {Metafile} from 'esbuild';
import ts from 'typescript';

import {SOURCE_FILE, describeInput, fromAngularCache, usedInputs} from './eval-check.js';
import {CliError} from './errors.js';

export interface WorkerReference {
  readonly outputRel: string;
  readonly runtimeSpecifier: string;
  readonly sourcePath: string;
  readonly sourceSpecifier: string;
  readonly origin: string;
  readonly line: number;
  readonly own: boolean;
}

export interface WorkerScanOptions {
  readonly pluginDir: string;
  readonly manifestEntry: string;
  readonly angularCacheDir?: string;
}

interface WorkerScanResult {
  readonly references: readonly WorkerReference[];
  readonly warnings: readonly string[];
}

interface WorkerCallLiteral {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

interface WorkerCall {
  readonly line: number;
  readonly callee: 'Worker' | 'SharedWorker';
  readonly literal?: WorkerCallLiteral;
  readonly objectUrl: boolean;
  /** The file declares the name itself, so this may not be the browser's worker. */
  readonly local: boolean;
}

interface ScriptInput {
  readonly sourcePath: string;
  readonly origin: string;
  readonly own: boolean;
}

const WORKER_EXTENSIONS = new Set(['.ts', '.js', '.mjs']);
const URL_SCHEME = /^(?:[a-zA-Z][a-zA-Z\d+.-]*:|\/\/)/;
const WORKER_NAME = /^(?:(?:globalThis|window|self)\.)?(Worker|SharedWorker)$/;
const CREATE_OBJECT_URL = /^(?:(?:globalThis|window|self)\.)?URL\.createObjectURL$/;
const MAYBE_WORKER = /\bnew\s[^;]{0,40}Worker\b/;
const SCRIPT_BLOCK = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/script>/gi;
const MARKUP_CALL =
  /new\s+(?:(?:globalThis|window|self)\.)?(Worker|SharedWorker)\s*\(\s*new\s+URL\s*\(\s*(['"`])([^'"`]+)\2\s*,\s*import\.meta\.url\s*,?\s*\)/g;

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;

  while (
    ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }

  return current;
}

/** The `new URL(...)` behind `new URL(...).href` and `new URL(...).toString()`. */
function unwrapUrl(node: ts.Expression): ts.Expression {
  const value = unwrapExpression(node);
  const member = ts.isCallExpression(value) ? unwrapExpression(value.expression) : value;

  return ts.isPropertyAccessExpression(member) && /^(?:href|toString)$/.test(member.name.text)
    ? unwrapExpression(member.expression)
    : value;
}

function isImportMetaUrl(node: ts.Expression | undefined): boolean {
  if (node === undefined) {
    return false;
  }

  const value = unwrapExpression(node);

  return ts.isPropertyAccessExpression(value)
    && value.name.text === 'url'
    && ts.isMetaProperty(value.expression)
    && value.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    && value.expression.name.text === 'meta';
}

function scriptOnly(path: string, text: string): string {
  if (!/\.(?:svelte|vue)$/i.test(path)) {
    return text;
  }

  const chars: string[] = text.split('').map((char) => char === '\n' || char === '\r' ? char : ' ');

  for (const match of text.matchAll(SCRIPT_BLOCK)) {
    const contentStart = (match.index ?? 0) + match[0].indexOf('>') + 1;
    const content = match[1] ?? '';

    for (let index = 0; index < content.length; index++) {
      chars[contentStart + index] = content[index] ?? ' ';
    }
  }

  return chars.join('');
}

function declaredWorkerNames(file: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    const name = (node as {readonly name?: ts.Node}).name;

    if (
      name !== undefined
      && ts.isIdentifier(name)
      && (name.text === 'Worker' || name.text === 'SharedWorker')
      && !ts.isPropertyAccessExpression(node)
      && !ts.isPropertyAssignment(node)
      && !ts.isPropertySignature(node)
    ) {
      names.add(name.text);
    }

    ts.forEachChild(node, visit);
  };

  visit(file);

  return names;
}

function urlLiteral(node: ts.Expression, file: ts.SourceFile): WorkerCallLiteral | undefined {
  const target = unwrapUrl(node);

  if (!ts.isNewExpression(target)) {
    return undefined;
  }

  const [rawAddress, base] = target.arguments ?? [];
  const address = rawAddress === undefined ? undefined : unwrapExpression(rawAddress);

  return address !== undefined && ts.isStringLiteralLike(address) && isImportMetaUrl(base)
    ? {value: address.text, start: address.getStart(file), end: address.end}
    : undefined;
}

/** All `new URL('...', import.meta.url)` in esbuild's output. It may rename `Worker`, so the class name is not asked. */
function bundledAddresses(bundle: string): WorkerCallLiteral[] {
  if (!bundle.includes('import.meta.url')) {
    return [];
  }

  const file = ts.createSourceFile('index.js', bundle, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: WorkerCallLiteral[] = [];
  const visit = (node: ts.Node): void => {
    const literal = ts.isNewExpression(node) ? urlLiteral(node, file) : undefined;

    if (literal !== undefined) {
      found.push(literal);
    }

    ts.forEachChild(node, visit);
  };

  visit(file);

  return found;
}

/** Calls in Svelte markup; the caller keeps only addresses the bundle holds too, so plain text does no harm. */
function markupCalls(path: string, text: string): WorkerCall[] {
  if (!path.endsWith('.svelte')) {
    return [];
  }

  return [...text.matchAll(MARKUP_CALL)].map((match) => {
    const start = match.index ?? 0;

    return {
      line: text.slice(0, start).split('\n').length,
      callee: match[1] as 'Worker' | 'SharedWorker',
      literal: {value: match[3] ?? '', start: 0, end: 0},
      objectUrl: false,
      local: false,
    };
  });
}

function workerCalls(path: string, text: string): WorkerCall[] {
  if (!SOURCE_FILE.test(path)) {
    return [];
  }

  const script = scriptOnly(path, text);

  if (!MAYBE_WORKER.test(script)) {
    return [];
  }

  const scriptKind = /\.(?:tsx|jsx)$/i.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, script, ts.ScriptTarget.Latest, true, scriptKind);
  const declared = declaredWorkerNames(file);
  const calls: WorkerCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      const expression = unwrapExpression(node.expression);
      const calleeText = expression.getText(file);
      const match = WORKER_NAME.exec(calleeText);

      if (match !== null) {
        const callee = match[1] as 'Worker' | 'SharedWorker';
        const local = calleeText === callee && declared.has(callee);
        const rawTarget = node.arguments?.[0];
        const target = rawTarget === undefined ? undefined : unwrapUrl(rawTarget);
        const literal = rawTarget === undefined ? undefined : urlLiteral(rawTarget, file);
        const objectUrl = target !== undefined
          && ts.isCallExpression(target)
          && CREATE_OBJECT_URL.test(unwrapExpression(target.expression).getText(file));

        if (literal !== undefined || !local) {
          calls.push({
            line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
            callee,
            ...(literal === undefined ? {} : {literal}),
            objectUrl,
            local,
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(file);

  return calls;
}

function isAuthorSource(pluginDir: string, sourcePath: string): boolean {
  const inside = relative(pluginDir, sourcePath);

  return inside !== ''
    && inside !== '..'
    && !inside.startsWith(`..${sep}`)
    && !isAbsolute(inside)
    && !inside.split(sep).includes('node_modules');
}

function usedScriptInputs(
  metafile: Metafile,
  pluginDir: string,
  angularCacheDir?: string,
): ScriptInput[] {
  const cacheDir = angularCacheDir === undefined ? undefined : realpathSync(resolve(angularCacheDir));
  const inputs: ScriptInput[] = [];
  const seen = new Set<string>();

  for (const input of [...usedInputs(metafile)].sort()) {
    const inputPath = resolve(process.cwd(), input);

    if (!existsSync(inputPath)) {
      continue;
    }

    const realInputPath = realpathSync(inputPath);
    const sourcePath = cacheDir === undefined
      ? realInputPath
      : fromAngularCache(pluginDir, cacheDir, realInputPath) ?? realInputPath;

    if (!SOURCE_FILE.test(sourcePath) || seen.has(sourcePath)) {
      continue;
    }

    seen.add(sourcePath);
    inputs.push({
      sourcePath,
      origin: describeInput(pluginDir, sourcePath).label,
      own: isAuthorSource(pluginDir, sourcePath),
    });
  }

  return inputs;
}

function workerError(origin: string, line: number, problem: string, advice: string): CliError {
  return new CliError(`${origin}:${line}: ${problem} ${advice}`);
}

export function libraryWorkerWarning(origin: string, line: number, reason: string): string {
  return `${origin}:${line}: a worker from a package is not packed: ${reason}. `
    + 'The plugin still loads; update the package if it needs the worker.';
}

function cannotTellWarning(origin: string, line: number, callee: 'Worker' | 'SharedWorker'): string {
  return `${origin}:${line}: mndw cannot tell which file this worker loads, so it does not pack a worker file. `
    + `Write new ${callee}(new URL('./worker.ts', import.meta.url), {type: 'module'}) with a relative file path.`;
}

/**
 * Finds worker references in the code esbuild kept. The bundle decides which calls are real. A literal worker in
 * the author's own file can be packed; a library call or a computed address only warns.
 */
export function collectWorkerReferences(
  metafile: Metafile,
  bundle: string,
  options: WorkerScanOptions,
): WorkerScanResult {
  const pluginDir = realpathSync(resolve(options.pluginDir));
  const warnings = new Set<string>();
  const candidates: WorkerReference[] = [];
  const kept = new Set(bundledAddresses(bundle).map((address) => address.value));

  for (const input of usedScriptInputs(metafile, pluginDir, options.angularCacheDir)) {
    const source = readFileSync(input.sourcePath, 'utf8');

    for (const call of [...workerCalls(input.sourcePath, source), ...markupCalls(input.sourcePath, source)]) {
      if (call.literal !== undefined && !kept.has(call.literal.value)) {
        continue;
      }

      const fail = (problem: string, advice: string, libraryReason = problem.replace(/\.$/, '')): void => {
        if (input.own) {
          throw workerError(input.origin, call.line, problem, advice);
        }

        warnings.add(libraryWorkerWarning(input.origin, call.line, libraryReason));
      };

      if (call.literal === undefined) {
        if (!call.objectUrl && input.own) {
          warnings.add(cannotTellWarning(input.origin, call.line, call.callee));
        }

        continue;
      }

      const sourceSpecifier = call.literal.value;

      if (call.local && !existsSync(resolve(dirname(input.sourcePath), sourceSpecifier.split(/[?#]/, 1)[0] ?? ''))) {
        continue;
      }

      if (URL_SCHEME.test(sourceSpecifier)) {
        const blocked = sourceSpecifier.startsWith('data:') ? 'a data: worker' : 'workers from another site';

        fail(
          `the worker ${sourceSpecifier} is a URL, not a file in the plugin.`,
          `mndw blocks ${blocked}. Write a relative path to a worker file in the plugin, such as './worker.ts'.`,
          `the worker ${sourceSpecifier} is a URL, not a local file`,
        );

        continue;
      }

      if (sourceSpecifier.startsWith('/')) {
        warnings.add(
          input.own
            ? `${input.origin}:${call.line}: the worker path ${sourceSpecifier} starts at the site root, so mndw `
              + 'does not pack it. Leave it if the plugin backend serves that address; otherwise write a path '
              + 'relative to the file that starts it, such as \'./worker.ts\'.'
            : libraryWorkerWarning(
              input.origin,
              call.line,
              `the worker path ${sourceSpecifier} starts at the site root`,
            ),
        );

        continue;
      }

      const pathPart = sourceSpecifier.split(/[?#]/, 1)[0] ?? sourceSpecifier;
      const workerSource = resolve(dirname(input.sourcePath), pathPart);
      const extension = extname(workerSource);

      if (!WORKER_EXTENSIONS.has(extension)) {
        fail(
          `the worker file ${sourceSpecifier} is not a .ts, .js or .mjs file.`,
          'Write the worker in a .ts, .js or .mjs file, such as \'./worker.ts\'.',
        );

        continue;
      }

      if (statSync(workerSource, {throwIfNoEntry: false})?.isFile() !== true) {
        const expected = relative(pluginDir, workerSource).split(sep).join('/');
        const expectedPath = expected.startsWith('..') ? sourceSpecifier : expected;

        fail(
          `the worker file ${sourceSpecifier} does not exist.`,
          `Write the worker file at ${expectedPath}, or change the path to the file you wrote.`,
        );

        continue;
      }

      const outputRel = join(dirname(options.manifestEntry), `${basename(workerSource, extname(workerSource))}.js`);

      if (outputRel === options.manifestEntry) {
        fail(
          `the worker output ${outputRel} is the plugin entry.`,
          'Rename the worker file so its output has another name.',
          `the worker ${sourceSpecifier} would replace the plugin entry ${outputRel}`,
        );

        continue;
      }

      const runtimePath = relative(dirname(options.manifestEntry), outputRel).split(sep)
        .join('/');

      candidates.push({
        outputRel,
        runtimeSpecifier: runtimePath.startsWith('.') ? runtimePath : `./${runtimePath}`,
        sourcePath: workerSource,
        sourceSpecifier,
        origin: input.origin,
        line: call.line,
        own: input.own,
      });
    }
  }

  const groups = new Map<string, WorkerReference[]>();

  for (const candidate of candidates) {
    const group = groups.get(candidate.outputRel);

    if (group === undefined) {
      groups.set(candidate.outputRel, [candidate]);
    } else {
      group.push(candidate);
    }
  }

  const references: WorkerReference[] = [];

  for (const [outputRel, group] of groups) {
    const sources = new Set(group.map((candidate) => candidate.sourcePath));

    if (sources.size > 1) {
      const own = group.filter((candidate) => candidate.own);

      if (new Set(own.map((candidate) => candidate.sourcePath)).size > 1) {
        const [first] = own;
        const second = own.find((candidate) => candidate.sourcePath !== first?.sourcePath);

        if (first !== undefined && second !== undefined) {
          throw workerError(
            second.origin,
            second.line,
            `the worker output ${outputRel} is also used by ${first.origin}:${first.line}.`,
            'Rename one of the worker files so the packed names differ.',
          );
        }
      }

      const ownSources = new Set(group.filter((candidate) => candidate.own).map((candidate) => candidate.sourcePath));

      if (ownSources.size === 1) {
        for (const candidate of group) {
          if (candidate.own) {
            references.push(candidate);
          } else {
            warnings.add(libraryWorkerWarning(
              candidate.origin,
              candidate.line,
              `your worker ${outputRel} has the same name`,
            ));
          }
        }

        continue;
      }

      for (const candidate of group) {
        const other = group.find((item) => item.sourcePath !== candidate.sourcePath) ?? candidate;

        warnings.add(libraryWorkerWarning(
          candidate.origin,
          candidate.line,
          `its output ${outputRel} would be the same file as a worker from ${other.origin}:${other.line}`,
        ));
      }

      continue;
    }

    references.push(...group);
  }

  return {references, warnings: [...warnings].sort()};
}

export function nestedWorkerWarnings(metafile: Metafile, bundle: string, pluginDir: string): string[] {
  const warnings = new Set<string>();
  const kept = new Set(bundledAddresses(bundle).map((address) => address.value));

  for (const input of usedScriptInputs(metafile, pluginDir)) {
    const source = readFileSync(input.sourcePath, 'utf8');

    for (const call of workerCalls(input.sourcePath, source)) {
      if (call.literal === undefined) {
        if (input.own && !call.objectUrl) {
          warnings.add(cannotTellWarning(input.origin, call.line, call.callee));
        }

        continue;
      }

      if (!kept.has(call.literal.value)) {
        continue;
      }

      warnings.add(
        input.own
          ? `${input.origin}:${call.line}: a worker started inside another worker is not packed. `
            + 'The plugin still loads; start it from the plugin entry instead.'
          : `${input.origin}:${call.line}: a worker from a package starts another worker, which is not packed. `
            + 'The plugin still loads; update the package if it needs the worker.',
      );
    }
  }

  return [...warnings].sort();
}

export function rewriteWorkerSpecifiers(
  contents: Uint8Array,
  references: readonly WorkerReference[],
): Buffer {
  if (references.length === 0) {
    return Buffer.from(contents);
  }

  const source = Buffer.from(contents).toString('utf8');
  const replacements = new Map<string, string>();

  for (const reference of references) {
    replacements.set(reference.sourceSpecifier, reference.runtimeSpecifier);
  }

  const edits: {readonly start: number; readonly end: number; readonly text: string}[] = [];

  for (const address of bundledAddresses(source)) {
    const replacement = replacements.get(address.value);

    if (replacement !== undefined) {
      edits.push({start: address.start, end: address.end, text: JSON.stringify(replacement)});
    }
  }

  edits.sort((left, right) => right.start - left.start);

  let rewritten = source;

  for (const edit of edits) {
    rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
  }

  return Buffer.from(rewritten);
}
