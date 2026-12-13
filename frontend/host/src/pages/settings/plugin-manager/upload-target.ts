export type UploadTarget = 'aarch64' | 'mips' | 'mipsel';

export interface UploadTargetMismatch {
  filename: string;
  archiveTarget: UploadTarget;
  deviceTarget: UploadTarget;
}

const UPLOAD_TARGETS: readonly UploadTarget[] = ['aarch64', 'mips', 'mipsel'];

/** Any archive whose name ends in `-<target>.zip` names the target; mndwd still checks the binary's ELF on install. */
const ARCHIVE_TARGET_SUFFIX = /-([a-z0-9]+)\.zip$/;

function targetForArchiveName(filename: string): UploadTarget | undefined {
  const suffix = ARCHIVE_TARGET_SUFFIX.exec(filename)?.[1];

  return UPLOAD_TARGETS.find((target) => target === suffix);
}

export function targetForDeviceArchitecture(raw: string | undefined): UploadTarget | undefined {
  return UPLOAD_TARGETS.find((target) => target === raw);
}

export function validateExampleUploadTarget(
  filename: string,
  rawArchitecture: string | undefined,
): UploadTargetMismatch | undefined {
  const deviceTarget = targetForDeviceArchitecture(rawArchitecture);
  const archiveTarget = targetForArchiveName(filename);

  if (deviceTarget === undefined || archiveTarget === undefined || deviceTarget === archiveTarget) {
    return undefined;
  }

  return {filename, archiveTarget, deviceTarget};
}
