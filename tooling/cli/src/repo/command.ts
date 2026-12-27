import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {resolve} from 'node:path';

import type {Command} from 'commander';

import {CliError} from '../errors.js';
import {getRepositoryPassphrase} from './passphrase.js';
import {addEntryCommand} from './entry-command.js';
import {createPublishSigner, publishRepository} from './publish.js';
import {verifyRepository} from './verify.js';
import {validateRepositoryUrl, writeRepositoryKeyPair} from './keygen.js';

interface KeygenCommandOptions {
  readonly keyFile: string;
  readonly publicKeyFile: string;
  readonly url?: string;
}

interface VerifyCommandOptions {
  readonly key?: string;
}

interface PublishCommandOptions {
  readonly site: string;
  readonly key: string;
  readonly publicKey: string;
  readonly previousPublicKey?: string;
  readonly add?: string[];
  readonly sourceCommit?: string;
  readonly revoke?: string[];
  readonly refresh?: boolean;
}

interface YankCommandOptions {
  readonly site: string;
  readonly key: string;
  readonly publicKey: string;
  readonly reason: string;
  readonly security?: boolean;
}

export interface RepositoryCommandDependencies {
  readonly input?: NodeJS.ReadableStream;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Repository command failed';
}

function readKeyText(path: string, label: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new CliError(`Could not read repository ${label} file`);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`;
}

export async function askToPublish(
  serial: number,
  input: NodeJS.ReadableStream = process.stdin,
): Promise<boolean> {
  const streamState = input as NodeJS.ReadableStream & {readonly destroyed?: boolean; readonly readableEnded?: boolean};

  if (streamState.destroyed === true || streamState.readableEnded === true) {
    return false;
  }

  const prompt = createInterface({input, output: process.stderr});
  let endFallback: NodeJS.Immediate | undefined;
  let onInputEnd: (() => void) | undefined;
  let onInputError: ((error: Error) => void) | undefined;

  try {
    const answer = await new Promise<string | null>((resolveAnswer, reject) => {
      let settled = false;
      const finish = (value: string | null): void => {
        if (settled) {
          return;
        }

        settled = true;

        resolveAnswer(value);
      };

      onInputEnd = (): void => {
        endFallback = setImmediate(() => finish(null));
      };
      onInputError = (error: Error): void => {
        if (settled) {
          return;
        }

        settled = true;

        reject(error);
      };

      input.once('end', onInputEnd);
      input.once('error', onInputError);

      prompt.question(`Publish serial ${serial}? [y/N] `)
        .then((value) => finish(value), onInputError);
    });

    return answer?.trim().toLowerCase() === 'y';
  } finally {
    if (endFallback !== undefined) {
      clearImmediate(endFallback);
    }

    if (onInputEnd !== undefined) {
      input.removeListener('end', onInputEnd);
    }

    if (onInputError !== undefined) {
      input.removeListener('error', onInputError);
    }

    prompt.close();
  }
}

function addPublishCommand(repo: Command, dependencies: RepositoryCommandDependencies): void {
  repo
    .command('publish')
    .description('verify, sign, and write a local plugin repository folder')
    .requiredOption('--site <folder>', 'local repository site folder')
    .requiredOption('--key <file>', 'encrypted repository secret key file')
    .requiredOption('--public-key <file>', 'matching usign public key file')
    .option('--previous-public-key <file>', 'public key file that signed the published index')
    .option('--add <paths...>', 'zip archive files or folders containing zip archives')
    .option('--source-commit <sha>', 'source commit for archives supplied with --add')
    .option(
      '--revoke <keyId>',
      'add a signing key id to the revocation list (repeatable)',
      (keyId: string, previous: string[] = []) => [...previous, keyId],
      [],
    )
    .option('--refresh', 're-sign the same content with a new serial and new index dates')
    .action(async (options: PublishCommandOptions) => {
      try {
        const signing = createPublishSigner(
          readKeyText(options.key, 'secret key'),
          readKeyText(options.publicKey, 'public key'),
          () => getRepositoryPassphrase(false),
        );
        const result = await publishRepository(
          {
            site: options.site,
            add: options.add,
            sourceCommit: options.sourceCommit,
            revoke: options.revoke,
            refresh: options.refresh,
            ...(options.previousPublicKey === undefined
              ? {}
              : {previousPublicKey: readKeyText(options.previousPublicKey, 'previous public key')}),
          },
          {
            publicKey: signing.publicKey,
            sign: signing.sign,
            confirm: async (serial: number, changeText: string, firstPublication: boolean): Promise<boolean> => {
              if (firstPublication) {
                process.stderr.write('Warning: this is the first publication; no signed starting index exists.\n');
              }

              process.stdout.write(`${changeText}\n`);

              return askToPublish(serial, dependencies.input ?? process.stdin);
            },
          },
        );

        if (!result.published) {
          process.stdout.write('Canceled; no repository files were written.\n');

          process.exitCode = 1;

          return;
        }

        const sitePath = resolve(options.site);

        process.stdout.write(`Wrote repository serial ${result.serial}. Review and run:\n`);
        process.stdout.write(`cd ${shellQuote(sitePath)}\n`);
        process.stdout.write('git diff --stat\n');
        process.stdout.write('git add -A\n');
        process.stdout.write(`git commit -m ${shellQuote(`Publish plugin repository serial ${result.serial}`)}\n`);
        process.stdout.write('git push\n');

        for (const warning of result.cleanupWarnings) {
          process.stderr.write(`Warning: ${warning}\n`);
        }
      } catch (error) {
        throw new CliError(errorText(error));
      }
    });
}

function addYankCommand(repo: Command, dependencies: RepositoryCommandDependencies): void {
  repo
    .command('yank <name> <version>')
    .description('withdraw a published plugin version with a reason')
    .requiredOption('--site <folder>', 'local repository site folder')
    .requiredOption('--key <file>', 'encrypted repository secret key file')
    .requiredOption('--public-key <file>', 'matching usign public key file')
    .requiredOption('--reason <text>', 'single-line reason for withdrawing this version')
    .option('--security', 'show a security notice at the top of the plugin pages')
    .action(async (name: string, version: string, options: YankCommandOptions) => {
      try {
        const signing = createPublishSigner(
          readKeyText(options.key, 'secret key'),
          readKeyText(options.publicKey, 'public key'),
          () => getRepositoryPassphrase(false),
        );
        const result = await publishRepository(
          {
            site: options.site,
            yank: {
              plugin: name,
              version,
              reason: options.reason,
              security: options.security === true,
            },
          },
          {
            publicKey: signing.publicKey,
            sign: signing.sign,
            confirm: async (serial: number, changeText: string): Promise<boolean> => {
              process.stdout.write(`${changeText}\n`);

              return askToPublish(serial, dependencies.input ?? process.stdin);
            },
          },
        );

        if (!result.published) {
          process.stdout.write('Canceled; no repository files were written.\n');

          process.exitCode = 1;

          return;
        }

        const sitePath = resolve(options.site);

        process.stdout.write(`Wrote repository serial ${result.serial}. Review and run:\n`);
        process.stdout.write(`cd ${shellQuote(sitePath)}\n`);
        process.stdout.write('git diff --stat\n');
        process.stdout.write('git add -A\n');
        process.stdout.write(`git commit -m ${shellQuote(`Publish plugin repository serial ${result.serial}`)}\n`);
        process.stdout.write('git push\n');

        for (const warning of result.cleanupWarnings) {
          process.stderr.write(`Warning: ${warning}\n`);
        }
      } catch (error) {
        throw new CliError(errorText(error));
      }
    });
}

/** Registers the initial repository commands on the main CLI program. */
export function addRepositoryCommand(program: Command, dependencies: RepositoryCommandDependencies = {}): void {
  const repo = program
    .command('repo')
    .description('create keys for, and verify, signed plugin repositories');

  repo
    .command('keygen')
    .description('create a passphrase-protected usign key and its public key file')
    .option('--key-file <path>', 'encrypted secret key file', 'mndw-repo-key.json')
    .option('--public-key-file <path>', 'plain usign public key file', 'mndw-repo.pub')
    .option('--url <address>', 'repository address for a ready device setting line')
    .action(async (options: KeygenCommandOptions) => {
      try {
        if (options.url !== undefined) {
          validateRepositoryUrl(options.url);
        }

        const passphrase = await getRepositoryPassphrase(true);
        const result = await writeRepositoryKeyPair(passphrase, options);

        process.stdout.write(`Encrypted key: ${result.keyFile}\n`);
        process.stdout.write(`Public key: ${result.publicKeyFile}\n`);
        process.stdout.write(`Key ID: ${result.keyId}\n`);

        if (result.deviceSetting === undefined) {
          process.stdout.write(`Key part: ${result.keyPart}\n`);
          process.stdout.write(
            'Append this key part after the repository\'s own address to form the device setting.\n',
          );
        } else {
          process.stdout.write(`Device setting: ${result.deviceSetting}\n`);
        }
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
      let missingArchiveSummary = '';

      if (result.missingYankedArchiveCount === 1) {
        missingArchiveSummary = ', 1 archive missing from withdrawn versions';
      } else if (result.missingYankedArchiveCount > 1) {
        missingArchiveSummary = `, ${result.missingYankedArchiveCount} archives missing from withdrawn versions`;
      }

      process.stdout.write(
        `Verified ${result.repositoryName}: key ${result.keyId}, ${result.pluginCount} plugins, `
          + `${result.versionCount} versions, ${result.archiveCount} archives${missingArchiveSummary}\n`,
      );

      if (Date.parse(result.expiresAt) <= Date.now()) {
        process.stderr.write(`Warning: repository index expired at ${result.expiresAt}\n`);
      }
    });

  addEntryCommand(repo);
  addPublishCommand(repo, dependencies);
  addYankCommand(repo, dependencies);
}
