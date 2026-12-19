export type UploadTarget = 'aarch64' | 'mips' | 'mipsel' | 'x86_64';

export interface UploadTargetMismatch {
  filename: string;
  archiveTarget: UploadTarget;
  deviceTarget: UploadTarget;
}

const UPLOAD_TARGETS: readonly UploadTarget[] = ['aarch64', 'mips', 'mipsel', 'x86_64'];

/** Any archive whose name ends in `-<target>.zip` names the target; mndwd still checks the binary's ELF on install. */
const ARCHIVE_TARGET_SUFFIX = /-([a-z0-9_]+)\.zip$/;

function targetForArchiveName(filename: string): UploadTarget | undefined {
  const suffix = ARCHIVE_TARGET_SUFFIX.exec(filename)?.[1];

  return UPLOAD_TARGETS.find((target) => target === suffix);
}

export function targetForBackendTarget(backendTarget: string | undefined): UploadTarget | undefined {
  return UPLOAD_TARGETS.find((target) => target === backendTarget);
}

export function validateExampleUploadTarget(
  filename: string,
  backendTarget: string | undefined,
): UploadTargetMismatch | undefined {
  const deviceTarget = targetForBackendTarget(backendTarget);
  const archiveTarget = targetForArchiveName(filename);

  if (deviceTarget === undefined || archiveTarget === undefined || deviceTarget === archiveTarget) {
    return undefined;
  }

  return {filename, archiveTarget, deviceTarget};
}
