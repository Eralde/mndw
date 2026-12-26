import {createCipheriv, createDecipheriv, randomBytes, scrypt} from 'node:crypto';

import {parseUsignSecretKey} from './usign.js';

const KEY_FILE_FORMAT = 'mndw-repo-secret-key';
const KEY_FILE_VERSION = 1;
const SCRYPT_N = 131_072;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MAX_SCRYPT_MEMORY = 160 * 1024 * 1024;
const DECRYPTION_ERROR = 'Unable to decrypt repository key file; check passphrase or file integrity';

interface RepositoryKeyFile {
  readonly format: typeof KEY_FILE_FORMAT;
  readonly version: typeof KEY_FILE_VERSION;
  readonly keyId: string;
  readonly kdf: {
    readonly name: 'scrypt';
    readonly N: typeof SCRYPT_N;
    readonly r: typeof SCRYPT_R;
    readonly p: typeof SCRYPT_P;
    readonly salt: string;
  };
  readonly cipher: 'aes-256-gcm';
  readonly nonce: string;
  readonly ciphertext: string;
}

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      passphrase.normalize('NFC'),
      salt,
      KEY_BYTES,
      {N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: MAX_SCRYPT_MEMORY},
      (error, key) => {
        if (error !== null) {
          reject(error);

          return;
        }

        resolve(key);
      },
    );
  });
}

function encodeBase64(value: Uint8Array): string {
  return Buffer.from(value).toString('base64');
}

function decodeBase64(value: unknown, length?: number): Buffer {
  if (typeof value !== 'string' || value === '') {
    throw new Error('invalid base64');
  }

  const decoded = Buffer.from(value, 'base64');

  if (decoded.toString('base64') !== value || (length !== undefined && decoded.length !== length)) {
    throw new Error('invalid base64');
  }

  return decoded;
}

function readKeyFile(text: string): RepositoryKeyFile {
  let value: unknown;

  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Invalid repository key file');
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid repository key file');
  }

  const data = value as Record<string, unknown>;

  const kdf = data.kdf;

  if (data.format !== KEY_FILE_FORMAT) {
    throw new Error('Invalid repository key file');
  }

  if (data.version !== KEY_FILE_VERSION) {
    throw new Error('Unsupported repository key file version');
  }

  if (
    !/^[0-9a-f]{16}$/.test(String(data.keyId))
    || typeof kdf !== 'object'
    || kdf === null
    || Array.isArray(kdf)
    || (kdf as Record<string, unknown>).name !== 'scrypt'
    || (kdf as Record<string, unknown>).N !== SCRYPT_N
    || (kdf as Record<string, unknown>).r !== SCRYPT_R
    || (kdf as Record<string, unknown>).p !== SCRYPT_P
    || data.cipher !== 'aes-256-gcm'
    || typeof data.nonce !== 'string'
    || typeof data.ciphertext !== 'string'
  ) {
    throw new Error('Invalid repository key file');
  }

  try {
    decodeBase64((kdf as Record<string, unknown>).salt, SALT_BYTES);
    decodeBase64(data.nonce, NONCE_BYTES);

    const ciphertext = decodeBase64(data.ciphertext);

    if (ciphertext.length <= GCM_TAG_BYTES || ciphertext.length > 4096) {
      throw new Error('Invalid repository key file');
    }
  } catch {
    throw new Error('Invalid repository key file');
  }

  return data as unknown as RepositoryKeyFile;
}

/** Reads the public key id stored beside the encrypted key without decrypting its secret bytes. */
export function readRepositoryKeyId(text: string): string {
  return readKeyFile(text).keyId;
}

export async function encryptRepositorySecretKey(secret: Uint8Array, passphrase: string): Promise<string> {
  if (passphrase.length === 0) {
    throw new Error('Passphrase must not be empty');
  }

  const usignSecret = parseUsignSecretKey(secret);
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  let derivedKey: Buffer | undefined;

  try {
    derivedKey = await deriveKey(passphrase, salt);

    const cipher = createCipheriv('aes-256-gcm', derivedKey, nonce);
    const encrypted = Buffer.concat([cipher.update(usignSecret), cipher.final(), cipher.getAuthTag()]);
    const file: RepositoryKeyFile = {
      format: KEY_FILE_FORMAT,
      version: KEY_FILE_VERSION,
      keyId: usignSecret.subarray(32, 40).toString('hex'),
      kdf: {name: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: encodeBase64(salt)},
      cipher: 'aes-256-gcm',
      nonce: encodeBase64(nonce),
      ciphertext: encodeBase64(encrypted),
    };

    return `${JSON.stringify(file, null, 2)}\n`;
  } finally {
    derivedKey?.fill(0);
    usignSecret.fill(0);
  }
}

export async function decryptRepositorySecretKey(text: string, passphrase: string): Promise<Buffer> {
  const file = readKeyFile(text);
  const salt = decodeBase64(file.kdf.salt, SALT_BYTES);
  const nonce = decodeBase64(file.nonce, NONCE_BYTES);
  const ciphertext = decodeBase64(file.ciphertext);
  const encrypted = ciphertext.subarray(0, -GCM_TAG_BYTES);
  const tag = ciphertext.subarray(-GCM_TAG_BYTES);
  const derivedKey = await deriveKey(passphrase, salt);
  let secret: Buffer | undefined;
  let plaintext: Buffer | undefined;
  let parsed: Buffer | undefined;

  try {
    const decipher = createDecipheriv('aes-256-gcm', derivedKey, nonce);

    decipher.setAuthTag(tag);

    plaintext = decipher.update(encrypted);
    secret = Buffer.concat([plaintext, decipher.final()]);

    plaintext.fill(0);

    plaintext = undefined;
    parsed = parseUsignSecretKey(secret);

    secret.fill(0);

    secret = undefined;

    if (parsed.subarray(32, 40).toString('hex') !== file.keyId) {
      parsed.fill(0);

      parsed = undefined;
      throw new Error(DECRYPTION_ERROR);
    }

    return parsed;
  } catch {
    secret?.fill(0);
    parsed?.fill(0);
    throw new Error(DECRYPTION_ERROR);
  } finally {
    plaintext?.fill(0);
    derivedKey.fill(0);
  }
}
