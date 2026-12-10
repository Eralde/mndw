// Runs the Nim example's scenario tests against this backend, one test host per scenario file. It needs a mndwd
// binary (`MNDW_DAEMON_BINARY` or `--daemon` of the CLI) and binds a Unix socket.
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NIM_DIR = path.resolve(PLUGIN_DIR, '../traceroute-widget-nim');
const TIMEOUT_MS = 30_000;

const build = spawnSync('mndw', ['build-backend', PLUGIN_DIR], {stdio: 'inherit', timeout: TIMEOUT_MS});

if (build.status !== 0) {
  console.error(`C++ backend build failed (${build.error?.message ?? `exit ${build.status ?? build.signal}`})`);
  process.exit(1);
}

// [test file, scenario]
const RUNS = [
  ['normal', 'normal'],
  ['unreachable', 'unreachable'],
  ['hang', 'hang'],
  ['not-found', 'not-found'],
  ['concurrent', 'normal'],
  ['reserve-before-start', 'reserved-start'],
  ['dropped', 'normal'],
];

let failed = 0;

for (const [test, scenario] of RUNS) {
  console.log(`# ${test} (traceroute-widget-nim/test/scenarios/${scenario}.json)`);

  const result = spawnSync(
    'mndw',
    [
      'test-backend',
      PLUGIN_DIR,
      '--scenario',
      path.join(NIM_DIR, 'test/scenarios', `${scenario}.json`),
      '--',
      process.execPath,
      '--test',
      path.join(NIM_DIR, 'test/backend', `${test}.scenario.js`),
    ],
    {stdio: 'inherit', timeout: TIMEOUT_MS, killSignal: 'SIGKILL'},
  );

  if (result.status !== 0) {
    console.error(`${test}: failed (${result.error?.message ?? `exit ${result.status ?? result.signal}`})`);
    failed += 1;
  }
}

console.log(failed === 0 ? `all ${RUNS.length} runs passed` : `${failed} of ${RUNS.length} runs failed`);
process.exitCode = failed === 0 ? 0 : 1;
