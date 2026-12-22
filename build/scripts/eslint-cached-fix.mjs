import {parseArgs} from 'node:util';

import {ESLint} from 'eslint';

import {isMainModule} from '../lib/is-main-module.mjs';

// `eslint --cache --fix` re-lints every cached file that still has any message, to give the fixer a chance at it.
// Warnings that no fixer touches (`max-lines-per-function`, `no-use-before-define`, ...) live in a few hundred files,
// so a warm run with nothing changed rebuilt almost every TypeScript program. This runs the cached check first and
// fixes only the files that report a fixable problem. The report is the same as `eslint --fix` prints: the messages
// that are left after fixing.

export const hasFixableMessage = (result) => result.fixableErrorCount + result.fixableWarningCount > 0;

export const lintCachedFix = async ({
  patterns,
  cacheLocation,
  ignorePatterns = [],
  overrideConfigFile,
  cwd = process.cwd(),
  fix = true,
}) => {
  const shared = {cwd, ignorePatterns, overrideConfigFile, errorOnUnmatchedPattern: false};
  const checked = await new ESLint({...shared, cache: true, cacheLocation}).lintFiles(patterns);
  const fixable = checked.filter(hasFixableMessage).map((result) => result.filePath);

  if (!fix || fixable.length === 0) {
    return checked;
  }

  // The cache is not used here: the check run stored these files as they were before the fix, and a rewritten file
  // is linted again on the next run anyway.
  const fixed = await new ESLint({...shared, fix: true}).lintFiles(fixable);

  await ESLint.outputFixes(fixed);

  const fixedByPath = new Map(fixed.map((result) => [result.filePath, result]));

  return checked.map((result) => fixedByPath.get(result.filePath) ?? result);
};

export const reportResults = async (results, cwd = process.cwd()) => {
  const formatter = await new ESLint({cwd}).loadFormatter('stylish');
  const output = await formatter.format(results);

  if (output) {
    console.log(output);
  }

  return results.some((result) => result.errorCount > 0) ? 1 : 0;
};

const main = async () => {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      'cache-location': {type: 'string'},
      'config': {type: 'string'},
      'ignore-pattern': {type: 'string', multiple: true},
      'no-fix': {type: 'boolean', default: false},
    },
  });

  if (!values['cache-location'] || positionals.length === 0) {
    console.error(
      'usage: eslint-cached-fix.mjs --cache-location <file> [--config <file>] [--no-fix]'
        + ' [--ignore-pattern <glob>]... <pattern>...',
    );

    return 2;
  }

  // A broken config or an unreadable file ends the run with one line and exit 2, as the ESLint CLI does.
  try {
    const results = await lintCachedFix({
      patterns: positionals,
      cacheLocation: values['cache-location'],
      ignorePatterns: values['ignore-pattern'],
      overrideConfigFile: values.config,
      fix: !values['no-fix'],
    });

    return await reportResults(results);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));

    return 2;
  }
};

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = await main();
}
