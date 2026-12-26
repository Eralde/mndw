import {createHash} from 'node:crypto';

import {type Zippable, zipSync} from 'fflate';

import {type ProductTarget} from '../go-target.js';

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data)
    .digest('hex');
}

export function elfHeader(elfClass: number, byteOrder: number, machine: number): Uint8Array {
  const bytes = new Uint8Array(64);

  bytes.set([0x7f, 0x45, 0x4c, 0x46], 0);

  bytes[4] = elfClass;
  bytes[5] = byteOrder;

  new DataView(bytes.buffer).setUint16(18, machine, byteOrder === 1);

  return bytes;
}

export const ELF: Record<ProductTarget, Uint8Array> = {
  aarch64: elfHeader(2, 1, 183),
  mips: elfHeader(1, 2, 8),
  mipsel: elfHeader(1, 1, 8),
};

export function zipFiles(files: Record<string, string | Uint8Array>, level: 0 | 1 | 9 = 9): Uint8Array {
  const zippable: Zippable = {};

  for (const [name, contents] of Object.entries(files)) {
    zippable[name] = typeof contents === 'string' ? Buffer.from(contents) : contents;
  }

  return zipSync(zippable, {level});
}
