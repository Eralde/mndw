/** Limits the daemon enforces and the host must agree with. The daemon reports them with `GET /api/mgmt/runtime`. */
export interface DaemonLimits {
  /** Largest plugin ZIP the daemon accepts, in bytes. */
  maxUploadBytes: number;
  /** How long the daemon lets one opkg operation run, in milliseconds. */
  opkgTimeoutMs: number;
}

let known: DaemonLimits | undefined;

/** Keeps what the daemon last reported; until then the host has no number of its own to show. */
export function rememberDaemonLimits(limits: DaemonLimits): void {
  known = {maxUploadBytes: limits.maxUploadBytes, opkgTimeoutMs: limits.opkgTimeoutMs};
}

export function getDaemonLimits(): DaemonLimits | undefined {
  return known;
}

/** Drops the remembered limits (tests, and a session that ends). */
export function forgetDaemonLimits(): void {
  known = undefined;
}
