import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, test} from 'vitest';

import {decryptRepositorySecretKey} from './key-file.js';
import {writeRepositoryKeyPair} from './keygen.js';
import {parseUsignPublicKey, signUsignMessage, verifyUsignSignature} from './usign.js';

const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mndw-repo-keygen-'));

  directories.push(directory);

  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe('repository keygen', () => {
  test('writes a 0600 encrypted secret key and compatible usign public key', async () => {
    const directory = tempDirectory();
    const keyFile = join(directory, 'K1.json');
    const publicKeyFile = join(directory, 'K1.pub');
    const passphrase = 'keygen-test-passphrase';
    const result = await writeRepositoryKeyPair(passphrase, {keyFile, publicKeyFile});
    const keyText = readFileSync(keyFile, 'utf8');
    const publicText = readFileSync(publicKeyFile, 'utf8');
    const secret = await decryptRepositorySecretKey(keyText, passphrase);
    const message = Buffer.from('keygen compatibility');

    try {
      expect(statSync(keyFile).mode.toString(8).slice(-3)).toBe('600');
      expect(result.keyId).toBe(parseUsignPublicKey(publicText).id);
      expect(result.deviceSetting).toBe(`https://example.org/repo/#ed25519:${result.publicKey}`);
      expect(keyText).not.toContain(passphrase);
      expect(verifyUsignSignature(message, signUsignMessage(message, secret), [publicText]))
        .toBe(result.keyId);
    } finally {
      secret.fill(0);
    }
  });

  test('refuses to overwrite existing key files', async () => {
    const directory = tempDirectory();
    const keyFile = join(directory, 'K1.json');
    const publicKeyFile = join(directory, 'K1.pub');
    const options = {keyFile, publicKeyFile};

    await writeRepositoryKeyPair('keygen-test-passphrase', options);

    const originalKey = readFileSync(keyFile);
    const originalPublicKey = readFileSync(publicKeyFile);

    await expect(writeRepositoryKeyPair('different-passphrase', options))
      .rejects.toThrow('Could not write key files (EEXIST); existing files are never overwritten');
    expect(readFileSync(keyFile)).toEqual(originalKey);
    expect(readFileSync(publicKeyFile)).toEqual(originalPublicKey);
  });

  test('removes a newly created secret file when the public key path already exists', async () => {
    const directory = tempDirectory();
    const keyFile = join(directory, 'K1.json');
    const publicKeyFile = join(directory, 'K1.pub');
    const originalPublicKey = Buffer.from('keep this public key');

    writeFileSync(publicKeyFile, originalPublicKey);

    await expect(writeRepositoryKeyPair('keygen-test-passphrase', {keyFile, publicKeyFile}))
      .rejects.toThrow('Could not write key files (EEXIST); existing files are never overwritten');
    expect(existsSync(keyFile)).toBe(false);
    expect(readFileSync(publicKeyFile)).toEqual(originalPublicKey);
  });
});
