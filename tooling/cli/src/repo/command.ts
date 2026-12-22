import type {Command} from 'commander';

import {CliError} from '../errors.js';
import {getRepositoryPassphrase} from './passphrase.js';
import {verifyRepository} from './verify.js';
import {writeRepositoryKeyPair} from './keygen.js';

interface KeygenCommandOptions {
  readonly keyFile: string;
  readonly publicKeyFile: string;
}

interface VerifyCommandOptions {
  readonly key?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Repository command failed';
}

/** Registers the initial repository commands on the main CLI program. */
export function addRepositoryCommand(program: Command): void {
  const repo = program
    .command('repo')
    .description('create keys for, and verify, signed plugin repositories');

  repo
    .command('keygen')
    .description('create a passphrase-protected usign key and its public key file')
    .option('--key-file <path>', 'encrypted secret key file', 'mndw-repo-key.json')
    .option('--public-key-file <path>', 'plain usign public key file', 'mndw-repo.pub')
    .action(async (options: KeygenCommandOptions) => {
      try {
        const passphrase = await getRepositoryPassphrase(true);
        const result = await writeRepositoryKeyPair(passphrase, options);

        process.stdout.write(`Encrypted key: ${result.keyFile}\n`);
        process.stdout.write(`Public key: ${result.publicKeyFile}\n`);
        process.stdout.write(`Key ID: ${result.keyId}\n`);
        process.stdout.write(`Device setting: ${result.deviceSetting}\n`);
      } catch (error) {
        throw new CliError(errorText(error));
      }
    });

  repo
    .command('verify <folder-or-address>')
    .description('check a repository signature and every published archive')
    .option('--key <public-key-or-file>', 'usign public key file or base64 key (URL fragment is also accepted)')
    .action(async (source: string, options: VerifyCommandOptions) => {
      const result = await verifyRepository(source, options.key);

      process.stdout.write(
        `Verified ${result.repositoryName}: key ${result.keyId}, ${result.pluginCount} plugins, `
          + `${result.versionCount} versions, ${result.archiveCount} archives\n`,
      );

      if (Date.parse(result.expiresAt) <= Date.now()) {
        process.stderr.write(`Warning: repository index expired at ${result.expiresAt}\n`);
      }
    });
}
