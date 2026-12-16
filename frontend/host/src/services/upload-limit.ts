import {getDaemonLimits} from './daemon-limits.js';

/** The daemon's upload cap in bytes, or undefined until the daemon has reported it. */
export function getUploadLimitBytes(): number | undefined {
  return getDaemonLimits()?.maxUploadBytes;
}

export function getUploadLimitLabel(
  hostT: (key: string, values?: Record<string, unknown>) => string,
): string {
  const bytes = getUploadLimitBytes();

  if (bytes === undefined) {
    return hostT('settings.plugin-manager.upload-limit-unknown');
  }

  const megabytes = bytes / (1024 * 1024);

  return `${megabytes} ${hostT('settings.plugin-manager.upload-limit-unit')}`;
}
