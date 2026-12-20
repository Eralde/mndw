import {SDK_VERSION} from '@mndw/sdk';
import {sharedDependencyVersions} from '@mndw/sdk-internal/shared-dependencies';

/** Supported lock schema version — mirrors CLI `lock.ts` `LOCK_VERSION`. */
export const SUPPORTED_LOCK_VERSION = 1;

/** The subset of `mndw.lock.json` the host reads for the load-time version check. */
export interface HostLock {
  readonly sdkVersion: string;
  readonly sharedDependencies: Record<string, string>;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  return Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * Fetches and parses a plugin's `mndw.lock.json`. Total: always resolves to a `HostLock`
 * or `null`, never rejects. A missing / unreachable / malformed / unsupported lock yields
 * `null` and is skipped silently — hand-assembled plugins are never penalized.
 */
export async function readPluginLock(dir: string, fetchImpl: typeof fetch = fetch): Promise<HostLock | null> {
  try {
    const response = await fetchImpl(`${dir}/mndw.lock.json`);

    if (!response.ok) {
      return null;
    }

    const data = await response.json() as unknown;

    if (typeof data !== 'object' || data === null) {
      return null;
    }

    const objectData = data as {
      lockVersion?: unknown;
      sdkVersion?: unknown;
      sharedDependencies?: unknown;
    };

    if (objectData.lockVersion !== SUPPORTED_LOCK_VERSION) {
      return null;
    }

    const sdkVersion = objectData.sdkVersion;
    const sharedDependencies = objectData.sharedDependencies;

    if (typeof sdkVersion !== 'string' || !isStringRecord(sharedDependencies)) {
      return null;
    }

    return {sdkVersion, sharedDependencies};
  } catch {
    return null;
  }
}

/** Parses a numeric version prefix, retaining optional minor information for compatibility warnings. */
export function parseVersion(raw: string): {major: number; minor: number | null} | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const match = /^(\d+)(?:\.(\d+))?(?:[.+-]|$)/.exec(raw.trim());

  if (match === null) {
    return null;
  }

  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? null : Number(match[2]),
  };
}

/** Returns the npm-caret compatibility level for a version, or null when it cannot be parsed. */
export function compatibilityLevel(raw: string): string | null {
  const parsed = parseVersion(raw);

  if (parsed === null) {
    return null;
  }

  if (parsed.major > 0) {
    return String(parsed.major);
  }

  if (parsed.minor === null) {
    return '0';
  }

  return `0.${parsed.minor}`;
}

export type InstallVersionWarningKind = 'sdk-major' | 'sdk-newer-minor' | 'shared-major';

export interface InstallVersionWarning {
  readonly kind: InstallVersionWarningKind;
  readonly name: string;
  readonly pluginVersion: string;
  readonly hostVersion: string;
}

/** A plugin's compatibility level for one package against the level this host provides, as the settings row shows it. */
export interface PluginVersionMismatch {
  readonly name: string;
  readonly pluginLevel: string;
  readonly hostLevel: string;
}

interface LockVersionMismatch {
  readonly kind: 'major' | 'newer-minor';
  readonly name: string;
  readonly pluginVersion: string;
  readonly hostVersion: string;
  readonly pluginLevel: string;
  readonly hostLevel: string;
}

interface LockVersionComparison {
  readonly sdk: LockVersionMismatch | null;
  readonly shared: readonly LockVersionMismatch[];
}

function compareVersion(name: string, pluginVersion: string, hostVersion: string): LockVersionMismatch | null {
  const plugin = parseVersion(pluginVersion);
  const host = parseVersion(hostVersion);
  const pluginLevel = compatibilityLevel(pluginVersion);
  const hostLevel = compatibilityLevel(hostVersion);

  if (plugin === null || host === null || pluginLevel === null || hostLevel === null) {
    return null;
  }

  const newerMinor = plugin.major > 0 && plugin.minor !== null && host.minor !== null && plugin.minor > host.minor;
  const kind = pluginLevel === hostLevel ? 'newer-minor' : 'major';

  if (kind === 'newer-minor' && !newerMinor) {
    return null;
  }

  return {kind, name, pluginVersion, hostVersion, pluginLevel, hostLevel};
}

/** The one lock-to-host comparison; each output keeps only the parts its contract needs. */
function compareLockVersions(
  lock: HostLock,
  hostVersions: Record<string, string>,
  hostSdkVersion: string,
): LockVersionComparison {
  const shared: LockVersionMismatch[] = [];

  for (const [specifier, pluginVersion] of Object.entries(lock.sharedDependencies)) {
    const hostVersion = hostVersions[specifier];

    if (hostVersion === undefined) {
      continue;
    }

    const mismatch = compareVersion(specifier, pluginVersion, hostVersion);

    if (mismatch !== null) {
      shared.push(mismatch);
    }
  }

  return {sdk: compareVersion('@mndw/sdk', lock.sdkVersion, hostSdkVersion), shared};
}

/** Collects non-blocking install warnings for SDK and host-provided shared dependency versions. */
export function getInstallVersionWarnings(
  lock: HostLock,
  hostVersions: Record<string, string> = sharedDependencyVersions(),
  hostSdkVersion: string = SDK_VERSION,
): InstallVersionWarning[] {
  const warnings: InstallVersionWarning[] = [];
  const {sdk, shared} = compareLockVersions(lock, hostVersions, hostSdkVersion);

  if (sdk !== null) {
    warnings.push({
      kind: sdk.kind === 'newer-minor' ? 'sdk-newer-minor' : 'sdk-major',
      name: sdk.name,
      pluginVersion: sdk.pluginVersion,
      hostVersion: sdk.hostVersion,
    });
  }

  for (const mismatch of shared) {
    if (mismatch.kind === 'major') {
      warnings.push({
        kind: 'shared-major',
        name: mismatch.name,
        pluginVersion: mismatch.pluginVersion,
        hostVersion: mismatch.hostVersion,
      });
    }
  }

  return warnings;
}

/**
 * Collects non-fatal mismatches when a plugin's compatibility levels differ from what the host
 * provides. A comparison is skipped when the host lacks the specifier or either side is unparsable.
 * The plugin still loads regardless.
 */
export function getPluginVersionMismatches(
  lock: HostLock,
  hostVersions: Record<string, string> = sharedDependencyVersions(),
  hostSdkVersion: string = SDK_VERSION,
): PluginVersionMismatch[] {
  const {sdk, shared} = compareLockVersions(lock, hostVersions, hostSdkVersion);
  const mismatches = shared
    .filter((mismatch) => mismatch.kind === 'major')
    .map(({name, pluginLevel, hostLevel}) => ({name, pluginLevel, hostLevel}));

  if (sdk !== null && sdk.kind === 'major') {
    mismatches.push({name: sdk.name, pluginLevel: sdk.pluginLevel, hostLevel: sdk.hostLevel});
  }

  return mismatches;
}

export function checkPluginVersions(
  name: string,
  lock: HostLock,
  hostVersions: Record<string, string> = sharedDependencyVersions(),
  hostSdkVersion: string = SDK_VERSION,
): PluginVersionMismatch[] {
  const mismatches = getPluginVersionMismatches(lock, hostVersions, hostSdkVersion);

  if (mismatches.length > 0) {
    // The console line stays English; the settings row formats the same mismatches through host i18n.
    const described = mismatches.map((mismatch) =>
      `${mismatch.name} @${mismatch.pluginLevel} (host provides @${mismatch.hostLevel})`
    );

    console.warn(
      `[mndw] plugin "${name}" was built against ${described.join(', ')}; `
        + 'it may misbehave with the versions this host provides',
    );
  }

  return mismatches;
}
