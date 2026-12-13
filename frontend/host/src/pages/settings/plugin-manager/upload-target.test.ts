import {describe, expect, it} from 'vitest';
import {targetForDeviceArchitecture, validateExampleUploadTarget} from './upload-target.js';

describe('upload target guidance', () => {
  it('maps known device architecture values to bare targets', () => {
    expect(targetForDeviceArchitecture('aarch64')).toBe('aarch64');
    expect(targetForDeviceArchitecture('mips')).toBe('mips');
    expect(targetForDeviceArchitecture('mipsel')).toBe('mipsel');
  });

  it('skips preflight when architecture is unknown or missing', () => {
    expect(targetForDeviceArchitecture(undefined)).toBeUndefined();
    expect(targetForDeviceArchitecture('unknown-cpu')).toBeUndefined();
    expect(validateExampleUploadTarget('widget-mips.zip', undefined)).toBeUndefined();
  });

  it.each(
    [
      ['aarch64', 'mips'],
      ['mips', 'mipsel'],
      ['mipsel', 'aarch64'],
    ] as const,
  )('reads the archive target from the %s suffix', (archiveTarget, deviceTarget) => {
    const filename = `widget-${archiveTarget}.zip`;

    expect(validateExampleUploadTarget(filename, archiveTarget)).toBeUndefined();
    expect(validateExampleUploadTarget(filename, deviceTarget)).toEqual({
      filename,
      archiveTarget,
      deviceTarget,
    });
  });

  it('ignores archives without a target suffix or with a near miss', () => {
    expect(validateExampleUploadTarget('widget.zip', 'mips')).toBeUndefined();
    expect(validateExampleUploadTarget('widget-mips64.zip', 'aarch64')).toBeUndefined();
    expect(validateExampleUploadTarget('widget-aarch64.zip.bak', 'mips')).toBeUndefined();
    expect(validateExampleUploadTarget('widget-MIPS.zip', 'aarch64')).toBeUndefined();
  });

  it('applies the suffix rule to builtin plugin names too', () => {
    expect(validateExampleUploadTarget('device-info-widget-mipsel.zip', 'mips')).toEqual({
      filename: 'device-info-widget-mipsel.zip',
      archiveTarget: 'mipsel',
      deviceTarget: 'mips',
    });
  });
});
