import {describe, expect, it} from 'vitest';
import {toAsciiHostname} from './hostname.js';

describe('toAsciiHostname', () => {
  it.each([
    ['bücher.example', 'xn--bcher-kva.example'],
    ['пример.рф', 'xn--e1afmkfd.xn--p1ai'],
  ])('converts %s to punycode', (name, expected) => {
    expect(toAsciiHostname(name)).toBe(expected);
  });

  it.each([
    'example.com',
    '::1',
    '2001:db8::1',
    '8.8.8.8',
    'Example.COM',
    'example.com/path',
    'bücher.example/path',
    'bücher.example:8080',
    'user@bücher.example',
  ])('leaves %s for the backend to judge', (name) => {
    expect(toAsciiHostname(name)).toBe(name);
  });
});
