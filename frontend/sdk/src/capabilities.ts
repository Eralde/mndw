/**
 * Grantable persistent RCI capabilities, in grant order. Single authority for the
 * SDK, the host, and the generated Go constants
 * (`daemon/contracts-go/manifest/capabilities_generated.go`).
 */
export const PERSISTENT_RCI_CAPABILITIES = ['persistent-rci-session:read', 'persistent-rci-session:write'] as const;

export type PersistentRciCapability = (typeof PERSISTENT_RCI_CAPABILITIES)[number];

/** Event capability grammar. Shared with Go via `pnpm generate-contracts`; keep it flag-free and RE2-compatible. */
export const EVENT_CAPABILITY_PATTERN = /^events:(\*|[a-z][a-z0-9]*(?:,[a-z][a-z0-9]*)*)$/;

export const isPersistentRciCapability = (value: string): value is PersistentRciCapability => {
  return (PERSISTENT_RCI_CAPABILITIES as readonly string[]).includes(value);
};
