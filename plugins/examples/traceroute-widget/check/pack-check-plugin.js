import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

import {addFakeToArchive} from './lib/check-archive.js';

const USAGE = 'usage: node check/pack-check-plugin.js --zip <in.zip> --out <out.zip>';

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
    const fake = readFileSync(new URL('./fake-traceroute.sh', import.meta.url));

    writeFileSync(options.out, addFakeToArchive(readFileSync(options.zip), fake));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
