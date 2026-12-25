import type {Command} from 'commander';

import {buildVersionEntryFromFiles} from './entry.js';

/** Registers `mndw repo entry <archives...>` on the repository command group. */
export function addEntryCommand(parent: Command): Command {
  parent
    .command('entry <archives...>')
    .description('print the repository index entry for one plugin version from its archives')
    .action((archives: string[]) => {
      const entry = buildVersionEntryFromFiles(archives);

      process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
    });

  return parent;
}
