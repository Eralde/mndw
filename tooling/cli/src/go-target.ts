import {CliError} from './errors.js';

/** Product targets supported by daemon and plugin cross-builds. */
export const PRODUCT_TARGETS = ['aarch64', 'mips', 'mipsel'] as const;

export type ProductTarget = (typeof PRODUCT_TARGETS)[number];

export function isProductTarget(value: string): value is ProductTarget {
  return (PRODUCT_TARGETS as readonly string[]).includes(value);
}

export const ZIP_TARGET_ALL = 'all';

/** Display order for every user-facing target list. */
export const ZIP_TARGET_CHOICES = ['mipsel', 'mips', 'aarch64', ZIP_TARGET_ALL] as const;

/** Expands a --target value; throws CliError for anything but a product target or `all`. */
export function parseZipTargets(value: string): readonly ProductTarget[] {
  if (value === ZIP_TARGET_ALL) {
    return PRODUCT_TARGETS;
  }

  if (isProductTarget(value)) {
    return [value];
  }

  const head = ZIP_TARGET_CHOICES.slice(0, -1).join(', ');
  const last = ZIP_TARGET_CHOICES[ZIP_TARGET_CHOICES.length - 1];

  throw new CliError(`unknown --target "${value}": expected ${head}, or ${last}`);
}

/** Go toolchain environment for one product target. */
export interface GoTargetConfig {
  readonly GOARCH: string;
  readonly GOARM?: string;
  readonly GOMIPS?: string;
}

export const GO_TARGETS: Record<ProductTarget, GoTargetConfig> = {
  aarch64: {GOARCH: 'arm64'},
  mips: {GOARCH: 'mips', GOMIPS: 'softfloat'},
  mipsel: {GOARCH: 'mipsle', GOMIPS: 'softfloat'},
};

/** Builds a cross-build environment while leaving cache ownership to the caller. */
export function goTargetEnvironment(target: ProductTarget): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...GO_TARGETS[target],
    GOOS: 'linux',
    CGO_ENABLED: '0',
  };
}
