import {readFileSync, writeFileSync} from 'node:fs';

import {isMainModule} from '../../build/lib/is-main-module.mjs';
import {addLinesToArchive} from './lib/check-archive.js';

const USAGE = 'usage: node tooling/host-check/pack-check-plugin.js --zip <in.zip> --out <out.zip>';

function parseArguments(argv) {
  const values = {};

  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];

    if ((name !== '--zip' && name !== '--out') || value === undefined) {
      return null;
    }

    values[name.slice(2)] = value;
  }

  if (values.zip === undefined || values.out === undefined) {
    return null;
  }

  return {zip: values.zip, out: values.out};
}

function main(argv) {
  const options = parseArguments(argv);

  if (options === null) {
    console.error(USAGE);
    return 2;
  }

  try {
    const lines = readFileSync(new URL('./lines.sh', import.meta.url));

    writeFileSync(options.out, addLinesToArchive(readFileSync(options.zip), lines));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  return 0;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
