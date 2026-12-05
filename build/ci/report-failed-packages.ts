import {existsSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const SUMMARY_FILE = 'pnpm-exec-summary.json';

// pnpm reports only "failed in N packages"; its --report-summary file is the one place that names them.
export const getFailedPackageDirs = (summary: unknown): string[] => {
  if (typeof summary !== 'object' || summary === null || !('executionStatus' in summary)) {
    throw new Error(`${SUMMARY_FILE} has no executionStatus`);
  }

  const {executionStatus} = summary;

  if (typeof executionStatus !== 'object' || executionStatus === null) {
    throw new Error(`${SUMMARY_FILE} has no executionStatus`);
  }

  return Object.entries(executionStatus as Record<string, {status?: unknown} | null>)
    .filter(([, entry]) => entry?.status === 'failure')
    .map(([dir]) => dir);
};

const getPackageName = (dir: string): string => {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {name?: unknown};

    return typeof manifest.name === 'string' ? manifest.name : dir;
  } catch {
    return dir;
  }
};

const runReport = (): void => {
  const summaryPath = join(REPO_ROOT, SUMMARY_FILE);

  if (!existsSync(summaryPath)) {
    console.log(`No ${SUMMARY_FILE}: pnpm stopped before running any package.`);

    return;
  }

  const names = getFailedPackageDirs(JSON.parse(readFileSync(summaryPath, 'utf8')) as unknown).map(getPackageName);

  if (names.length === 0) {
    console.log('Every package passed.');

    return;
  }

  console.log(`Failed packages (${names.length}):`);

  for (const name of names) {
    console.log(`  ${name}`);
    console.log(`::error title=Package tests failed::${name}`);
  }
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReport();
}
