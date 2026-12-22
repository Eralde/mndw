import {describe, expect, it} from 'vitest';

import {CliError} from '../errors.js';
import {elfTarget} from './elf.js';
import {elfHeader} from './test-helpers.js';

describe('elfTarget', () => {
  it.each(
    [
      [2, 1, 183, 'aarch64'],
      [1, 2, 8, 'mips'],
      [1, 1, 8, 'mipsel'],
    ] as const,
  )('maps ELF class %i byte order %i machine %i to %s', (elfClass, byteOrder, machine, target) => {
    expect(elfTarget(elfHeader(elfClass, byteOrder, machine))).toBe(target);
  });

  it.each([
    ['non-ELF bytes', new Uint8Array([0x7f, 0x45, 0x4c]), 'not an ELF file'],
    ['truncated ELF header', new Uint8Array(19).fill(0), 'not an ELF file'],
    ['invalid class', elfHeader(3, 1, 183), 'invalid ELF header'],
    ['invalid byte order', elfHeader(2, 3, 183), 'invalid ELF header'],
    ['32-bit aarch64', elfHeader(1, 1, 183), 'aarch64 must be 64-bit little-endian'],
    ['big-endian aarch64', elfHeader(2, 2, 183), 'aarch64 must be 64-bit little-endian'],
    ['64-bit mips', elfHeader(2, 2, 8), 'MIPS must be 32-bit'],
    ['x86-64 ELF', elfHeader(2, 1, 62), 'unsupported ELF machine 62'],
  ])('refuses %s', (_name, bytes, message) => {
    expect(() => {
      elfTarget(bytes);
    }).toThrow(CliError);
    expect(() => {
      elfTarget(bytes);
    }).toThrow(message);
  });
});
