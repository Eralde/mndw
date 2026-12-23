import {type PluginRciManager, type RciQuery, RciResponseHelper} from '@mndw/sdk';

/** The device accepts any six-octet MAC; nothing else may reach the command path. */
const WAKE_MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;

export type WakeFailure = 'invalid-mac' | 'rejected' | 'no-reply';

export class WakeError extends Error {
  public readonly failure: WakeFailure;

  /** The device's own error text, or null when it sent none. */
  public readonly reason: string | null;

  public constructor(failure: WakeFailure, reason: string | null = null) {
    super(reason ?? failure);

    this.name = 'WakeError';
    this.failure = failure;
    this.reason = reason;
  }
}

export function isWakeMac(mac: string): boolean {
  return WAKE_MAC_PATTERN.test(mac);
}

/** `ip hotspot wake <mac>` is an action: it changes no configuration, so there is no save step. */
export function buildWakeQuery(mac: string): RciQuery {
  return {path: 'ip.hotspot.wake', data: {mac: mac.toLowerCase()}};
}

type RciReply = Parameters<typeof RciResponseHelper.getErrors>[0];

function firstErrorMessage(response: RciReply): string | null {
  for (const error of Object.values(RciResponseHelper.getErrors(response))) {
    if (error.message.trim() !== '') {
      return error.message.trim();
    }
  }

  return null;
}

/**
 * Asks the device to send a Wake on LAN packet. Resolving means the device accepted the command; whether the client
 * wakes shows only as it going online later.
 */
export async function wakeClient(rci: PluginRciManager, mac: string, signal?: AbortSignal): Promise<void> {
  if (!isWakeMac(mac)) {
    throw new WakeError('invalid-mac');
  }

  const response = await rci.query(buildWakeQuery(mac), signal === undefined ? undefined : {signal});

  if (response === undefined || response === null || typeof response !== 'object') {
    throw new WakeError('no-reply');
  }

  if (RciResponseHelper.hasErrors(response)) {
    throw new WakeError('rejected', firstErrorMessage(response));
  }
}
