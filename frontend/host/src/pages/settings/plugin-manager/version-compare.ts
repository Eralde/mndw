export type VersionDirection = 'older' | 'same' | 'newer' | 'unknown';

const NUMERIC_VERSION = /^v?(\d+(?:\.\d+)*)$/;

function parseVersion(version: string): number[] | undefined {
  const match = NUMERIC_VERSION.exec(version.trim());

  return match?.[1]?.split('.').map(Number);
}

/**
 * Where `to` stands relative to `from`: `newer` is an upgrade. A manifest version is any non-empty string, so one that
 * is not plain dotted numbers (a pre-release tag, a date label) has no direction and gives `unknown`; so does a
 * number too large to compare exactly. Missing trailing parts count as zero: `1.2` is the same as `1.2.0`.
 */
export function compareVersions(from: string, to: string): VersionDirection {
  const left = parseVersion(from);
  const right = parseVersion(to);

  if (left === undefined || right === undefined || ![...left, ...right].every(Number.isSafeInteger)) {
    return 'unknown';
  }

  const length = Math.max(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;

    if (a !== b) {
      return b > a ? 'newer' : 'older';
    }
  }

  return 'same';
}
