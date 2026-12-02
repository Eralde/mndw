import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

import {packCopies, readArchive, readPluginDirectory} from './lib/pack-copies.js';

const USAGE = [
  'usage: node check/pack-copies.js (--zip <in.zip> | --dir <plugin dir>) --count <n> --out <dir>',
  '',
  '  writes <out>/<name>-1.zip … <name>-<n>.zip, the same plugin under n ids (manifest.name <name>-<i>)',
].join('\n');

const OPTIONS = new Set(['--zip', '--dir', '--count', '--out']);

function parseArguments(argv) {
  const values = {};

  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];

    if (!OPTIONS.has(name) || value === undefined || value.startsWith('--') || name in values) {
      return null;
    }

    values[name.slice(2)] = value;
  }

  const count = Number(values.count);

  if ((values.zip === undefined) === (values.dir === undefined) || values.out === undefined) {
    return null;
  }

  if (!Number.isInteger(count) || count < 1) {
    return null;
  }

  return {zip: values.zip, dir: values.dir, count, out: values.out};
}

function main(argv) {
  const options = parseArguments(argv);

  if (options === null) {
    console.error(USAGE);
    return 2;
  }

  try {
    const files = options.zip === undefined
      ? readPluginDirectory(options.dir)
      : readArchive(readFileSync(options.zip));

    mkdirSync(options.out, {recursive: true});

    for (const {name, archive} of packCopies(files, options.count)) {
      const file = path.join(options.out, `${name}.zip`);

      writeFileSync(file, archive);
      console.log(file);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
