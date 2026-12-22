import {CliError} from '../errors.js';
import {type ProductTarget} from '../go-target.js';

const ELF_HEADER_LENGTH = 20;
const ELF_CLASS_32 = 1;
const ELF_CLASS_64 = 2;
const ELF_DATA_LSB = 1;
const ELF_DATA_MSB = 2;
const MACHINE_MIPS = 8;
const MACHINE_AARCH64 = 183;

export function isElfMagic(data: Uint8Array): boolean {
  return data.length >= ELF_HEADER_LENGTH
    && data[0] === 0x7f
    && data[1] === 0x45
    && data[2] === 0x4c
    && data[3] === 0x46;
}

/** Maps an ELF header to the router product target its class, byte order and machine can run on. */
export function elfTarget(data: Uint8Array): ProductTarget {
  if (!isElfMagic(data)) {
    throw new CliError('not an ELF file');
  }

  const elfClass = data[4];
  const byteOrder = data[5];
  const validClass = elfClass === ELF_CLASS_32 || elfClass === ELF_CLASS_64;
  const validOrder = byteOrder === ELF_DATA_LSB || byteOrder === ELF_DATA_MSB;

  if (!validClass || !validOrder) {
    throw new CliError('invalid ELF header');
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const machine = view.getUint16(18, byteOrder === ELF_DATA_LSB);

  if (machine === MACHINE_AARCH64) {
    if (elfClass !== ELF_CLASS_64 || byteOrder !== ELF_DATA_LSB) {
      throw new CliError('unsupported ELF: aarch64 must be 64-bit little-endian');
    }

    return 'aarch64';
  }

  if (machine === MACHINE_MIPS) {
    if (elfClass !== ELF_CLASS_32) {
      throw new CliError('unsupported ELF: MIPS must be 32-bit');
    }

    return byteOrder === ELF_DATA_MSB ? 'mips' : 'mipsel';
  }

  throw new CliError(`unsupported ELF machine ${machine}`);
}
