import {closeSync, fchmodSync, openSync, unlinkSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

import {encryptRepositorySecretKey} from './key-file.js';
import {createUsignKeyPair, publicKeyFile} from './usign.js';

export interface KeygenOptions {
  readonly keyFile?: string;
  readonly publicKeyFile?: string;
}

export interface KeygenResult {
  readonly keyId: string;
  readonly keyFile: string;
  readonly publicKeyFile: string;
  readonly publicKey: string;
  readonly deviceSetting: string;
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

    return {
      keyId: pair.keyId,
      keyFile: keyPath,
      publicKeyFile: publicPath,
      publicKey: pair.publicKey.toString('base64'),
      deviceSetting: `https://example.org/repo/#ed25519:${pair.publicKey.toString('base64')}`,
    };
  } finally {
    pair.secretKey.fill(0);
  }
}
