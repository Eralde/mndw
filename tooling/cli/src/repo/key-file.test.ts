import {describe, expect, test} from 'vitest';

import {decryptRepositorySecretKey, encryptRepositorySecretKey} from './key-file.js';
import {createUsignKeyPair} from './usign.js';

const PASSPHRASE = 'key-file-test-passphrase';

describe('repository key file', () => {
  test('encrypts and decrypts usign secret bytes with the declared wrapper', async () => {
    const pair = createUsignKeyPair();

    try {
      const text = await encryptRepositorySecretKey(pair.secretKey, PASSPHRASE);
      const file = JSON.parse(text) as Record<string, unknown>;
      const decrypted = await decryptRepositorySecretKey(text, PASSPHRASE);

      expect(file).toMatchObject({
        format: 'mndw-repo-secret-key',
        version: 1,
        keyId: pair.keyId,
        cipher: 'aes-256-gcm',
        kdf: {name: 'scrypt', N: 131_072, r: 8, p: 1},
      });
      expect(decrypted).toEqual(pair.secretKey);
      expect(text).not.toContain(PASSPHRASE);
      expect(text).not.toContain(pair.secretKey.subarray(40, 72).toString('base64'));

      decrypted.fill(0);
    } finally {
      pair.secretKey.fill(0);
    }
  });

  test('wrong passphrase and tampered ciphertext give the same plain error', async () => {
    const pair = createUsignKeyPair();

    try {
      const text = await encryptRepositorySecretKey(pair.secretKey, PASSPHRASE);
      const file = JSON.parse(text) as Record<string, unknown>;
      const encryptedText = String(file.ciphertext);
      const tamperedCiphertext = `${encryptedText.startsWith('A') ? 'B' : 'A'}${encryptedText.slice(1)}`;

      const tampered = JSON.stringify({...file, ciphertext: tamperedCiphertext});

      await expect(decryptRepositorySecretKey(text, 'wrong-passphrase')).rejects.toMatchObject({
        message: 'Unable to decrypt repository key file; check passphrase or file integrity',
      });
      await expect(decryptRepositorySecretKey(tampered, PASSPHRASE)).rejects.toMatchObject({
        message: 'Unable to decrypt repository key file; check passphrase or file integrity',
      });
    } finally {
      pair.secretKey.fill(0);
    }
  });

  test('refuses an unknown key file version before attempting decryption', async () => {
    const pair = createUsignKeyPair();

    try {
      const text = await encryptRepositorySecretKey(pair.secretKey, PASSPHRASE);
      const file = JSON.parse(text) as {version: number};

      await expect(decryptRepositorySecretKey(JSON.stringify({...file, version: 2}), PASSPHRASE))
        .rejects.toThrow('Unsupported repository key file version');
    } finally {
      pair.secretKey.fill(0);
    }
  });
});

describe('repository key file protection', () => {
  test('uses the same NFC passphrase bytes for encryption and decryption', async () => {
    const pair = createUsignKeyPair();

    try {
      const text = await encryptRepositorySecretKey(pair.secretKey, 'cafe\u0301');
      const decrypted = await decryptRepositorySecretKey(text, 'café');

      expect(decrypted).toEqual(pair.secretKey);
      decrypted.fill(0);
    } finally {
      pair.secretKey.fill(0);
    }
  });

  test('reports malformed format and encoded fields as an invalid key file', async () => {
    const pair = createUsignKeyPair();

    try {
      const text = await encryptRepositorySecretKey(pair.secretKey, PASSPHRASE);
      const file = JSON.parse(text) as Record<string, unknown>;
      const kdf = file.kdf as Record<string, unknown>;
      const invalidFiles = [
        {...file, format: 'other', version: 2},
        {...file, kdf: {...kdf, salt: '!'}},
        {...file, nonce: '!'},
        {...file, ciphertext: '!'},
      ];

      for (const invalid of invalidFiles) {
        await expect(decryptRepositorySecretKey(JSON.stringify(invalid), PASSPHRASE))
          .rejects.toThrow('Invalid repository key file');
      }
    } finally {
      pair.secretKey.fill(0);
    }
  });

  test('accepts only the declared scrypt work factor', async () => {
    const pair = createUsignKeyPair();

    try {
      const text = await encryptRepositorySecretKey(pair.secretKey, PASSPHRASE);
      const file = JSON.parse(text) as Record<string, unknown>;
      const kdf = file.kdf as Record<string, unknown>;

      await expect(decryptRepositorySecretKey(JSON.stringify({...file, kdf: {...kdf, N: 32_768}}), PASSPHRASE))
        .rejects.toThrow('Invalid repository key file');
    } finally {
      pair.secretKey.fill(0);
    }
  });
});
