import {readFileSync} from 'node:fs';
import path from 'node:path';

import {describe, expect, it} from 'vitest';

import {packagedMndwd} from './packaged-mndwd.js';

const packageNameAt = (binary) => {
  const dir = path.dirname(path.dirname(binary));

  return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
};

describe('packagedMndwd', () => {
  it('points into the platform package the CLI ships', () => {
    const binary = packagedMndwd('linux', 'x64', path.resolve('check/lib/packaged-mndwd.js'));

    expect(path.basename(binary)).toBe('mndwd');
    expect(path.basename(path.dirname(binary))).toBe('bin');
    expect(packageNameAt(binary)).toBe('@mndw/mndwd-linux-x64');
  });

  it('names the .exe on Windows', () => {
    const binary = packagedMndwd('win32', 'x64', path.resolve('check/lib/packaged-mndwd.js'));

    expect(path.basename(binary)).toBe('mndwd.exe');
  });

  it('throws for a platform the CLI does not ship', () => {
    expect(() => packagedMndwd('linux', 'riscv64', path.resolve('check/lib/packaged-mndwd.js'))).toThrow();
  });
});
