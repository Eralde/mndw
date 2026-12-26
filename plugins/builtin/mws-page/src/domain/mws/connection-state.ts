/** A reboot ends here at the latest: the extender may be back before the poll noticed. */
export const REBOOT_WAIT_LIMIT_MS = 5 * 60 * 1000;

/**
 * A live session counts as the extender's new session only this long after the accepted reboot. Until then it is
 * the old session that has not noticed the shutdown yet. It equals `mwsd`'s guard against a second reboot.
 */
export const REBOOT_SETTLE_MS = 60 * 1000;

/** "Connecting" is shown this long for a node the page saw online without a session; then it is "disconnected". */
export const RECONNECT_LABEL_MS = 3 * 60 * 1000;

export type NodeConnectionState = 'rebooting' | 'reconnecting';

export interface ConnectionStateInput {
  readonly isController: boolean;
  readonly isOnline: boolean;
  /** Absent: `mwsd` has no session record for the node. */
  readonly sessionLive: boolean | undefined;
  readonly extraFeaturesActive: boolean;
  /** When `mwsd` accepted the last reboot; null when it reports none. */
  readonly rebootAcceptedAt: number | null;
  /** When the page first saw the node online without a session; null when it is not in that state. */
  readonly sessionlessSince: number | null;
}

/**
 * The reason a node's remote control is not live, when the page knows one. A reboot wins over a reconnect: the node
 * is expected to be away and to come back by itself.
 */
export function deriveConnectionState(input: ConnectionStateInput, now: number): NodeConnectionState | undefined {
  if (input.isController || !input.extraFeaturesActive) {
    return undefined;
  }

  if (isRebooting(input, now)) {
    return 'rebooting';
  }

  if (
    input.isOnline
    && input.sessionLive === false
    && input.sessionlessSince !== null
    && now - input.sessionlessSince < RECONNECT_LABEL_MS
  ) {
    return 'reconnecting';
  }

  return undefined;
}

function isRebooting(input: ConnectionStateInput, now: number): boolean {
  const acceptedAt = input.rebootAcceptedAt;

  if (acceptedAt === null) {
    return false;
  }

  const elapsed = now - acceptedAt;

  if (elapsed >= REBOOT_WAIT_LIMIT_MS) {
    return false;
  }

  return !(input.sessionLive === true && elapsed >= REBOOT_SETTLE_MS);
}
