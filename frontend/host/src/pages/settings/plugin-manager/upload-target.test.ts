import {describe, expect, it} from 'vitest';
import {targetForBackendTarget, validateExampleUploadTarget} from './upload-target.js';

describe('upload target guidance', () => {
  it('maps daemon backend targets to archive targets', () => {
    expect(targetForBackendTarget('aarch64')).toBe('aarch64');
    expect(targetForBackendTarget('mips')).toBe('mips');
    expect(targetForBackendTarget('mipsel')).toBe('mipsel');
    expect(targetForBackendTarget('x86_64')).toBe('x86_64');
  });

  it('skips preflight when the daemon target is unknown or missing', () => {
    expect(targetForBackendTarget(undefined)).toBeUndefined();
    expect(targetForBackendTarget('unknown-cpu')).toBeUndefined();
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

  it('checks archives against the daemon target on an x86_64 dev host', () => {
    expect(validateExampleUploadTarget('widget-mips.zip', 'x86_64')).toEqual({
      filename: 'widget-mips.zip',
      archiveTarget: 'mips',
      deviceTarget: 'x86_64',
    });
    expect(validateExampleUploadTarget('widget-x86_64.zip', 'mips')).toEqual({
      filename: 'widget-x86_64.zip',
      archiveTarget: 'x86_64',
      deviceTarget: 'mips',
    });
  });
});
