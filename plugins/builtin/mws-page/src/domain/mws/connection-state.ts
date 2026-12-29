/** A reboot ends here at the latest: the extender may be back before the poll noticed. */
export const REBOOT_WAIT_LIMIT_MS = 5 * 60 * 1000;

/** "Connecting" is shown this long for a node the page saw online without a session; then it is "disconnected". */
export const RECONNECT_LABEL_MS = 3 * 60 * 1000;

export type NodeConnectionState = 'rebooting' | 'reconnecting';

export interface ConnectionStateInput {
  readonly isController: boolean;
  readonly isOnline: boolean;
  /** Absent: `mwsd` has no session record for the node. */
  readonly sessionLive: boolean | undefined;
  readonly extraFeaturesActive: boolean;
  /**
   * When `mwsd` accepted the last reboot; null when it reports none. `mwsd` stops reporting a reboot once the node's
   * session is live again after it, so a session lost later is not taken for the same reboot.
   */
  readonly rebootAcceptedAt: number | null;
  /** The page saw the node's uptime fall below its value at the first sight of this reboot: the node has restarted. */
  readonly rebootOver: boolean;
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

  return acceptedAt !== null && !input.rebootOver && now - acceptedAt < REBOOT_WAIT_LIMIT_MS;
}
