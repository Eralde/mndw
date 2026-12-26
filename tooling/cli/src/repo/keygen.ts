import {closeSync, fchmodSync, openSync, unlinkSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

import {encryptRepositorySecretKey} from './key-file.js';
import {createUsignKeyPair, publicKeyFile} from './usign.js';

const INVALID_REPOSITORY_URL = 'Repository URL must be an http or https address ending in /';

export interface KeygenOptions {
  readonly keyFile?: string;
  readonly publicKeyFile?: string;
  readonly url?: string;
}

export interface KeygenResult {
  readonly keyId: string;
  readonly keyFile: string;
  readonly publicKeyFile: string;
  readonly publicKey: string;
  readonly keyPart: string;
  readonly deviceSetting: string | undefined;
}

export function validateRepositoryUrl(value: string): string {
  let parsed: URL;

  try {
    parsed = new URL(value);
  } catch {
    throw new Error(INVALID_REPOSITORY_URL);
  }

  const validScheme = value.startsWith('http://') || value.startsWith('https://');

  if (
    !validScheme
    || parsed.host === ''
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || !value.endsWith('/')
    || /[?#]/.test(value)
    || /%(?![0-9A-Fa-f]{2})/.test(value)
    || parsed.href !== value
    || value.trim() !== value
  ) {
    throw new Error(INVALID_REPOSITORY_URL);
  }

  return value;
}

function writeKeyFiles(keyPath: string, keyText: string, publicPath: string, publicText: string): void {
  let keyFd: number | undefined;
  let publicFd: number | undefined;
  let errorCode = 'unknown';

  try {
    keyFd = openSync(keyPath, 'wx', 0o600);
    publicFd = openSync(publicPath, 'wx', 0o644);

    fchmodSync(keyFd, 0o600);
    fchmodSync(publicFd, 0o644);
    writeFileSync(keyFd, keyText, 'utf8');
    writeFileSync(publicFd, publicText, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      errorCode = error.code;
    }

    if (publicFd !== undefined) {
      closeSync(publicFd);

      publicFd = undefined;

      unlinkSync(publicPath);
    }

    if (keyFd !== undefined) {
      closeSync(keyFd);

      keyFd = undefined;

      unlinkSync(keyPath);
    }

    throw new Error(`Could not write key files (${errorCode}); existing files are never overwritten`);
  } finally {
    if (publicFd !== undefined) {
      closeSync(publicFd);
    }

    if (keyFd !== undefined) {
      closeSync(keyFd);
    }
  }
}

export async function writeRepositoryKeyPair(passphrase: string, options: KeygenOptions = {}): Promise<KeygenResult> {
  const repositoryUrl = options.url === undefined ? undefined : validateRepositoryUrl(options.url);
  const keyPath = resolve(options.keyFile ?? 'mndw-repo-key.json');
  const publicPath = resolve(options.publicKeyFile ?? 'mndw-repo.pub');

  if (keyPath === publicPath) {
    throw new Error('Secret and public key files must use different paths');
  }

  const pair = createUsignKeyPair();

  try {
    const keyText = await encryptRepositorySecretKey(pair.secretKey, passphrase);
    const publicText = publicKeyFile(pair.publicKey);

    writeKeyFiles(keyPath, keyText, publicPath, publicText);

    const keyPart = `#ed25519:${pair.publicKey.toString('base64')}`;

    return {
      keyId: pair.keyId,
      keyFile: keyPath,
      publicKeyFile: publicPath,
      publicKey: pair.publicKey.toString('base64'),
      keyPart,
      deviceSetting: repositoryUrl === undefined ? undefined : `${repositoryUrl}${keyPart}`,
    };
  } finally {
    pair.secretKey.fill(0);
  }
}
