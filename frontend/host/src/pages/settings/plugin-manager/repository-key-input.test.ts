import {describe, expect, it} from 'vitest';

import {isValidPublicKey, parseKeyInput} from './repository-key-input.js';

const KEY = 'RWR68sNdr70Wum0IZKhveb+62dcLXhqS2YTb5mLIG+/R+KFH7IZaatPf';
const SIGNATURE_LINE = Buffer.concat([Buffer.from('Ed'), Buffer.alloc(72)]).toString('base64');
const WRONG_PREFIX_LINE = Buffer.alloc(42).toString('base64');
const PADDED_LINE = Buffer.concat([Buffer.from('Ed'), Buffer.alloc(39)]).toString('base64');

describe('isValidPublicKey', () => {
  it.each(
    [
      ['a valid key line', KEY, true],
      ['the index.json.sig line (valid base64, 74 bytes)', SIGNATURE_LINE, false],
      ['a 56-character base64 line whose payload does not start with Ed', WRONG_PREFIX_LINE, false],
      ['a padded line', PADDED_LINE, false],
      ['a non-base64 line', 'not-a-public-key', false],
    ] as const,
  )('%s', (_label, key, expected) => {
    expect(isValidPublicKey(key)).toBe(expected);
  });
});

describe('parseKeyInput', () => {
  it('takes the key line as it is, without the spaces around it', () => {
    expect(parseKeyInput(`  ${KEY}\n`)).toEqual({publicKey: KEY, address: undefined});
  });

  it('takes the second line of the .pub file text, with either line ending', () => {
    expect(parseKeyInput(`untrusted comment: public key 7af2c35dafbd16ba\n${KEY}\n`).publicKey).toBe(KEY);
    expect(parseKeyInput(`untrusted comment: mndw\r\n${KEY}\r\n`).publicKey).toBe(KEY);
  });

  it('splits the device line that keygen prints into the address and the key', () => {
    // The shape of `writeRepositoryKeyPair`'s `deviceSetting`: the key is plain base64, not percent-encoded.
    expect(parseKeyInput(`https://example.org/repo/#ed25519:${KEY}\n`)).toEqual({
      publicKey: KEY,
      address: 'https://example.org/repo/',
    });
  });

  it('takes the key part that keygen prints alone, without an address', () => {
    expect(parseKeyInput(`#ed25519:${KEY}\n`)).toEqual({publicKey: KEY, address: undefined});
    expect(parseKeyInput(`#ed25519:${encodeURIComponent(KEY)}`).publicKey).toBe(KEY);
  });

  it('reads a percent-encoded key in the device line, and keeps one it cannot decode', () => {
    expect(parseKeyInput(`https://example.org/repo/#ed25519:${encodeURIComponent(KEY)}`).publicKey).toBe(KEY);
    expect(parseKeyInput('https://example.org/repo/#ed25519:%E0%A4%A').publicKey).toBe('%E0%A4%A');
  });

  it('leaves anything else for the daemon to refuse', () => {
    expect(parseKeyInput('')).toEqual({publicKey: '', address: undefined});
    expect(parseKeyInput(`some comment\n${KEY}`).publicKey).toBe(`some comment\n${KEY}`);
    expect(parseKeyInput(`${KEY}\n${KEY}`).publicKey).toBe(`${KEY}\n${KEY}`);
    expect(parseKeyInput(`https://example.org/repo/#other:${KEY}`).address).toBeUndefined();
  });
});
