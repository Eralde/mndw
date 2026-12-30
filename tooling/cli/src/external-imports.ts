import {existsSync, realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import type {Metafile} from 'esbuild';

import {CliError} from './errors.js';
import {describeInput, fromAngularCache} from './eval-check.js';
import {packageNameOf} from './lock.js';

export interface ExternalImportOptions {
  readonly pluginDir: string;
  readonly sharedSpecifiers: readonly string[];
  readonly angularCacheDir?: string;
}

const CSS_KINDS = new Set(['import-rule', 'url-token', 'file-loader']);
const REQUIRE_KINDS = new Set(['require-call', 'require-resolve']);
const STYLESHEET = '@mndw/ui/styles.css';
const BARE = /^(?:node:|(?![a-z][a-z0-9+.-]*:)[^./#])/i;
const issue = (severity: 'error' | 'warning', message: string) => {
  return {severity, message};
};

// Only a static JavaScript import the import map lacks stops the plugin loading.
export function externalImportProblem(
  origin: string,
  specifier: string,
  kind: string,
  sharedSpecifiers: readonly string[],
): {readonly severity: 'error' | 'warning'; readonly message: string} | undefined {
  if (!BARE.test(specifier)) {
    return undefined;
  }

  if (CSS_KINDS.has(kind)) {
    const css = STYLESHEET === specifier
      ? `${origin} references ${specifier}: CSS does not use the host's import map, so the browser skips it. Remove the import; the host already loads it.`
      : `${origin} references ${specifier}: CSS imports are URLs and do not use the host's import map, so the browser skips this stylesheet. Use a relative CSS import so mndw bundles it, or remove the import.`;

    return issue('warning', css);
  }

  if (REQUIRE_KINDS.has(kind)) {
    return issue(
      'warning',
      `${origin} requires ${specifier}: browsers have no require(), so this code fails if it runs. Use an import statement instead.`,
    );
  }

  if (sharedSpecifiers.includes(specifier)) {
    return undefined;
  }

  const provided = sharedSpecifiers.filter((entry) => packageNameOf(entry) === packageNameOf(specifier));
  const advice = specifier === STYLESHEET
    ? 'Remove the import; the host already loads it.'
    : specifier === '@angular/common/http' || specifier.startsWith('@angular/common/http/')
    ? 'Use ctx.device.rci to talk to the device, or ctx.backend for everything else.'
    : `The host provides only ${provided.join(' and ')} of this package: import from there, or do without it.`;

  const dynamic = kind === 'dynamic-import';
  const verb = dynamic ? 'dynamically imports' : 'imports';
  const sharedSubpath = provided.length > 0;
  const severity = dynamic && !sharedSubpath ? 'warning' : 'error';
  const failure = dynamic ? 'the import fails when it runs' : 'the plugin will not load';

  return issue(
    severity,
    `${origin} ${verb} ${specifier}: the host does not provide this entry, so ${failure}. ${advice}`,
  );
}

// Checks written external imports; throws on unmapped shared entries and returns remaining warnings.
export function checkExternalImports(metafile: Metafile, options: ExternalImportOptions): string[] {
  const pluginDir = realpathSync(resolve(options.pluginDir));
  const cacheDir = options.angularCacheDir === undefined ? undefined : realpathSync(resolve(options.angularCacheDir));
  const written = new Set(
    Object.values(metafile.outputs).flatMap((output) => {
      return output.imports
        .filter((imported) => imported.external === true)
        .map((imported) => `${imported.path}\0${imported.kind}`);
    }),
  );
  const issues = new Map<string, ReturnType<typeof issue>>();
  for (const [input, info] of Object.entries(metafile.inputs)) {
    const full = resolve(process.cwd(), input);
    const path = existsSync(full) ? realpathSync(full) : full;
    const source = cacheDir === undefined ? path : fromAngularCache(pluginDir, cacheDir, path) ?? path;
    const origin = describeInput(pluginDir, source).label;
    for (const imported of info.imports) {
      if (imported.external !== true || !written.has(`${imported.path}\0${imported.kind}`)) {
        continue;
      }
      const problem = externalImportProblem(origin, imported.path, imported.kind, options.sharedSpecifiers);

      if (problem !== undefined) {
        issues.set(`${problem.severity}\0${problem.message}`, problem);
      }
    }
  }
  const sorted = [...issues.values()].sort((left, right) => left.message < right.message ? -1 : 1);
  const errors = sorted.filter((item) => item.severity === 'error');
  if (errors.length > 0) {
    throw new CliError(`Plugin will not load:\n${errors.map((item) => `  ${item.message}`).join('\n')}`);
  }

  return sorted.filter((item) => item.severity === 'warning').map((item) => item.message);
}
