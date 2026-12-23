import {describe, expect, it} from 'vitest';

import {parseKeyInput} from './repository-key-input.js';

const KEY = 'RWR68sNdr70Wum0IZKhveb+62dcLXhqS2YTb5mLIG+/R+KFH7IZaatPf';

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
