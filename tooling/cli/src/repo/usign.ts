import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomFillSync,
  sign,
  verify as verifyEd25519,
} from 'node:crypto';

const PUBLIC_KEY_BYTES = 42;
const SECRET_KEY_BYTES = 104;
const SIGNATURE_BYTES = 74;
const PRIVATE_KEY_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PUBLIC_KEY_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export type UsignErrorReason =
  | 'signature-file'
  | 'bad-public-key'
  | 'secret-key'
  | 'revoked-key'
  | 'unknown-key-id'
  | 'bad-signature';

export class UsignError extends Error {
  constructor(public readonly reason: UsignErrorReason) {
    super(
      reason === 'revoked-key'
        ? 'Repository signing key is revoked'
        : reason === 'unknown-key-id'
        ? 'Repository signature uses an unknown key'
        : reason === 'bad-signature'
        ? 'Repository signature is invalid'
        : reason === 'bad-public-key'
        ? 'Invalid usign public key'
        : reason === 'secret-key'
        ? 'Invalid usign secret key'
        : 'Invalid usign signature file',
    );

    this.name = 'UsignError';
  }
}

export interface ParsedUsignPublicKey {
  readonly id: string;
  readonly key: ReturnType<typeof createPublicKey>;
  readonly payload: Buffer;
}

function rawPayload(
  value: string | Uint8Array,
  expectedBytes: number,
  reason: UsignErrorReason,
  requireComment = false,
): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);

  if (reason === 'secret-key' && typeof value !== 'string' && bytes.length === expectedBytes) {
    return bytes;
  }

  const text = bytes.toString('utf8');
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = normalized.split('\n');
  let encoded: string | undefined;

  if (lines.length === 2 && lines[0]?.startsWith('untrusted comment: ')) {
    encoded = lines[1];
  } else if (lines.length === 1 && !requireComment) {
    encoded = lines[0];
  }

  if (encoded === undefined || encoded === '') {
    throw new UsignError(reason);
  }

  const payload = Buffer.from(encoded, 'base64');

  if (
    payload.length !== expectedBytes
    || payload.toString('base64') !== encoded
  ) {
    throw new UsignError(reason);
  }

  return payload;
}

function privateKeyFromSeed(seed: Uint8Array): ReturnType<typeof createPrivateKey> {
  const der = Buffer.concat([PRIVATE_KEY_PREFIX, Buffer.from(seed)]);

  try {
    return createPrivateKey({key: der, format: 'der', type: 'pkcs8'});
  } finally {
    der.fill(0);
  }
}

export function parseUsignPublicKey(value: string | Uint8Array): ParsedUsignPublicKey {
  let payload: Buffer;

  try {
    payload = rawPayload(value, PUBLIC_KEY_BYTES, 'bad-public-key');
  } catch {
    throw new UsignError('bad-public-key');
  }

  if (payload.subarray(0, 2).toString('ascii') !== 'Ed') {
    throw new UsignError('bad-public-key');
  }

  const id = payload.subarray(2, 10).toString('hex');
  let key: ReturnType<typeof createPublicKey>;

  try {
    key = createPublicKey({
      key: Buffer.concat([PUBLIC_KEY_PREFIX, payload.subarray(10)]),
      format: 'der',
      type: 'spki',
    });
  } catch {
    throw new UsignError('bad-public-key');
  }

  return {id, key, payload};
}

export function parseUsignSecretKey(value: string | Uint8Array): Buffer {
  let payload: Buffer;

  try {
    payload = rawPayload(value, SECRET_KEY_BYTES, 'secret-key');
  } catch {
    throw new UsignError('secret-key');
  }

  if (
    payload.subarray(0, 4).toString('ascii') !== 'EdBK'
    || payload.readUInt32BE(4) !== 0
  ) {
    throw new UsignError('secret-key');
  }

  try {
    const derivedKey = createPublicKey(privateKeyFromSeed(payload.subarray(40, 72)));
    const derivedPublic = derivedKey.export({format: 'der', type: 'spki'}).subarray(-32);

    if (!derivedPublic.equals(payload.subarray(72, 104))) {
      throw new UsignError('secret-key');
    }
  } catch {
    throw new UsignError('secret-key');
  }

  return payload;
}

export function createUsignKeyPair(): {readonly secretKey: Buffer; readonly publicKey: Buffer; readonly keyId: string} {
  const seed = Buffer.alloc(32);
  const id = Buffer.alloc(8);
  const salt = Buffer.alloc(16);

  randomFillSync(seed);
  randomFillSync(id);
  randomFillSync(salt);

  const privateKey = privateKeyFromSeed(seed);
  const publicDer = createPublicKey(privateKey).export({format: 'der', type: 'spki'});
  const publicBytes = publicDer.subarray(-32);
  const checksum = createHash('sha512')
    .update(seed)
    .update(publicBytes)
    .digest()
    .subarray(0, 8);
  const secretKey = Buffer.alloc(SECRET_KEY_BYTES);

  secretKey.write('EdBK', 0, 'ascii');
  salt.copy(secretKey, 8);
  checksum.copy(secretKey, 24);
  id.copy(secretKey, 32);
  seed.copy(secretKey, 40);
  publicBytes.copy(secretKey, 72);

  const publicKey = Buffer.concat([Buffer.from('Ed', 'ascii'), id, publicBytes]);

  seed.fill(0);
  checksum.fill(0);

  return {secretKey, publicKey, keyId: id.toString('hex')};
}

export function publicKeyFile(payload: Uint8Array): string {
  const keyBytes = Buffer.from(payload);

  if (payload.byteLength !== PUBLIC_KEY_BYTES || keyBytes.subarray(0, 2).toString('ascii') !== 'Ed') {
    throw new UsignError('bad-public-key');
  }

  return `untrusted comment: mndw repository public key\n${keyBytes.toString('base64')}\n`;
}

export function signUsignMessage(message: Uint8Array, secret: string | Uint8Array): string {
  const payload = parseUsignSecretKey(secret);

  try {
    const signature = sign(null, Buffer.from(message), privateKeyFromSeed(payload.subarray(40, 72)));
    const keyId = payload.subarray(32, 40);
    const signaturePayload = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, signature]);

    return `untrusted comment: signature from mndw\n${signaturePayload.toString('base64')}\n`;
  } finally {
    payload.fill(0);
  }
}

export function verifyUsignSignature(
  message: Uint8Array,
  signature: string | Uint8Array,
  publicKeys: readonly (string | Uint8Array)[],
  revokedKeyIds: readonly string[] = [],
): string {
  let payload: Buffer;

  try {
    payload = rawPayload(signature, SIGNATURE_BYTES, 'signature-file', true);
  } catch {
    throw new UsignError('signature-file');
  }

  if (payload.subarray(0, 2).toString('ascii') !== 'Ed') {
    throw new UsignError('signature-file');
  }

  const id = payload.subarray(2, 10).toString('hex');

  if (revokedKeyIds.includes(id)) {
    throw new UsignError('revoked-key');
  }

  const parsedKeys = publicKeys.map((key) => parseUsignPublicKey(key));
  const seenIds = new Set<string>();

  for (const key of parsedKeys) {
    if (seenIds.has(key.id)) {
      throw new UsignError('bad-public-key');
    }

    seenIds.add(key.id);
  }

  const matched = parsedKeys.find((key) => key.id === id);

  if (matched === undefined) {
    throw new UsignError('unknown-key-id');
  }

  if (!verifyEd25519(null, Buffer.from(message), matched.key, payload.subarray(10, 74))) {
    throw new UsignError('bad-signature');
  }

  return id;
}
