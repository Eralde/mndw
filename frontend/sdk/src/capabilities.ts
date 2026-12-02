/**
 * Grantable persistent RCI capabilities, in grant order. Single authority for the
 * SDK, the host, and the generated Go constants
 * (`daemon/contracts-go/manifest/capabilities_generated.go`).
 */
export const PERSISTENT_RCI_CAPABILITIES = ['persistent-rci-session:read', 'persistent-rci-session:write'] as const;

export type PersistentRciCapability = (typeof PERSISTENT_RCI_CAPABILITIES)[number];

/** Event capability grammar. Shared with Go via `pnpm generate-contracts`; keep it flag-free and RE2-compatible. */
export const EVENT_CAPABILITY_PATTERN = /^events:(\*|[a-z][a-z0-9]*(?:,[a-z][a-z0-9]*)*)$/;

const EXEC_SEGMENT = '[A-Za-z0-9][A-Za-z0-9._+-]*';
const EXEC_OWN_NAME = String.raw`\.\/${EXEC_SEGMENT}(?:\/${EXEC_SEGMENT})*`;
const EXEC_NAME = `(?:${EXEC_SEGMENT}|${EXEC_OWN_NAME})`;

/** `exec:` declaration grammar. Shared with Go via `pnpm generate-contracts`; keep it flag-free and RE2-compatible. */
export const EXEC_CAPABILITY_PATTERN = new RegExp(
  `^exec:(\\*(?:,${EXEC_OWN_NAME})*|${EXEC_NAME}(?:,${EXEC_NAME})*)$`,
);

/** Programs commonly used to start or interpret other programs, for the approval warning. */
export const EXEC_LAUNCHER_NAMES = [
  'sh',
  'ash',
  'bash',
  'dash',
  'ksh',
  'zsh',
  'busybox',
  'env',
  'xargs',
  'nohup',
  'nice',
  'timeout',
  'setsid',
  'su',
  'chroot',
  'start-stop-daemon',
  'find',
  'awk',
  'lua',
  'perl',
  'python',
  'python3',
] as const;

export const isPersistentRciCapability = (value: string): value is PersistentRciCapability => {
  return (PERSISTENT_RCI_CAPABILITIES as readonly string[]).includes(value);
};
