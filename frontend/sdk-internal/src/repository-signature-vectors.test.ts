import {createPublicKey, verify} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {describe, expect, it} from 'vitest';

const root = join(import.meta.dirname, '../../../contracts/repository/fixtures/signatures');

interface Vector {
  name: string;
  signature: string;
  message: string;
  keys: string[];
  revoked: string[];
  result: 'accept' | 'reject';
  reason?: string;
}

type Outcome = 'accept' | 'signature-file' | 'bad-public-key' | 'revoked-key' | 'unknown-key-id' | 'bad-signature';

const SIGNATURE_BYTES = 74;
const PUBLIC_KEY_BYTES = 42;
const COMMENT_PREFIX = 'untrusted comment: ';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const readPayload = (text: string, length: number): Buffer | null => {
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  const [comment, encoded] = lines;

  if (lines.length !== 2 || comment === undefined || encoded === undefined || !comment.startsWith(COMMENT_PREFIX)) {
    return null;
  }

  const payload = Buffer.from(encoded, 'base64');

  if (
    payload.toString('base64') !== encoded || payload.length !== length || payload.subarray(0, 2).toString() !== 'Ed'
  ) {
    return null;
  }

  return payload;
};

// The rules of contracts/repository/api.md, written the shortest way. It is a reference for the vectors, not the
// device verifier.
const check = (vector: Vector): Outcome => {
  const signature = readPayload(readFileSync(join(root, vector.signature), 'utf8'), SIGNATURE_BYTES);

  if (signature === null) {
    return 'signature-file';
  }

  const keys = new Map<string, Buffer>();

  for (const file of vector.keys) {
    const payload = readPayload(readFileSync(join(root, file), 'utf8'), PUBLIC_KEY_BYTES);

    if (payload === null) {
      return 'bad-public-key';
    }

    keys.set(payload.subarray(2, 10).toString('hex'), payload.subarray(10));
  }

  const keyId = signature.subarray(2, 10).toString('hex');
  const key = keys.get(keyId);

  if (vector.revoked.includes(keyId)) {
    return 'revoked-key';
  }

  if (key === undefined) {
    return 'unknown-key-id';
  }

  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, key]),
    format: 'der',
    type: 'spki',
  });

  return verify(null, readFileSync(join(root, vector.message)), publicKey, signature.subarray(10))
    ? 'accept'
    : 'bad-signature';
};

const vectors = (JSON.parse(readFileSync(join(root, 'expected.json'), 'utf8')) as {vectors: Vector[]}).vectors;

describe('repository signature vectors', () => {
  it.each(vectors.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    expect(check(vector)).toBe(vector.result === 'accept' ? 'accept' : vector.reason);
  });
});
