import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {describe, expect, test} from 'vitest';

import {
  UsignError,
  createUsignKeyPair,
  parseUsignPublicKey,
  parseUsignSecretKey,
  signUsignMessage,
  verifyUsignSignature,
} from './usign.js';

interface SignatureVector {
  readonly name: string;
  readonly signature: string;
  readonly message: string;
  readonly keys: readonly string[];
  readonly revoked: readonly string[];
  readonly result: 'accept' | 'reject';
  readonly reason?: string;
}

const FIXTURE_ROOT = join(import.meta.dirname, '../../fixtures/repository/signatures');
const EXPECTED = JSON.parse(readFileSync(join(FIXTURE_ROOT, 'expected.json'), 'utf8')) as {
  readonly vectors: readonly SignatureVector[];
};

function fixture(name: string): Buffer {
  return readFileSync(join(FIXTURE_ROOT, name));
}

function reasonFor(error: unknown): string | undefined {
  return error instanceof UsignError ? error.reason : undefined;
}

function rejectionReason(action: () => void): string | undefined {
  try {
    action();
  } catch (error) {
    return reasonFor(error);
  }

  return undefined;
}

describe('usign repository keys and signatures', () => {
  test.each(EXPECTED.vectors)('$name matches the shared usign vector', (vector) => {
    const message = fixture(vector.message);
    const signature = fixture(vector.signature);
    const publicKeys = vector.keys.map((name) => fixture(name));

    if (vector.result === 'accept') {
      expect(verifyUsignSignature(message, signature, publicKeys, vector.revoked)).toMatch(/^[0-9a-f]{16}$/);

      return;
    }

    try {
      verifyUsignSignature(message, signature, publicKeys, vector.revoked);
      throw new Error('Expected the signature vector to be rejected');
    } catch (error) {
      expect(reasonFor(error)).toBe(vector.reason);
    }
  });

  test('Node signs the real usign vector with identical Ed25519 bytes', () => {
    const secret = parseUsignSecretKey(fixture('test.sec'));
    const signature = signUsignMessage(fixture('message.txt'), secret);
    const signedPayload = Buffer.from(signature.split('\n')[1] ?? '', 'base64');
    const vectorText = fixture('valid.sig')
      .toString('utf8')
      .split('\n')[1] ?? '';
    const vectorPayload = Buffer.from(vectorText, 'base64');

    expect(signedPayload).toEqual(vectorPayload);
  });

  test('reads the usign fingerprint from the public key file', () => {
    expect(parseUsignPublicKey(fixture('test.pub')).id).toBe('7af2c35dafbd16ba');
  });

  test('does not accept raw binary public keys or duplicate configured ids', () => {
    const publicText = fixture('test.pub').toString('utf8');
    const payloadText = publicText.split('\n')[1] ?? '';
    const rawPublicKey = Buffer.from(payloadText, 'base64');
    const signature = fixture('valid.sig');

    expect(rejectionReason(() => parseUsignPublicKey(rawPublicKey))).toBe('bad-public-key');
    expect(rejectionReason(() => verifyUsignSignature(fixture('message.txt'), signature, [publicText, publicText])))
      .toBe('bad-public-key');
  });

  test('writes the usign secret checksum from the key seed and public key', () => {
    const pair = createUsignKeyPair();

    try {
      const expected = createHash('sha512')
        .update(pair.secretKey.subarray(40, 72))
        .update(pair.secretKey.subarray(72, 104))
        .digest()
        .subarray(0, 8);

      expect(pair.secretKey.subarray(24, 32)).toEqual(expected);
    } finally {
      pair.secretKey.fill(0);
    }
  });
});
