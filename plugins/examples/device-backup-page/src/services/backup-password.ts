import {type PluginRciManager, RciResponseHelper} from '@mndw/sdk';
import {type KeyStrength, decodeStrength} from '../model/key-strength';

/**
 * - `set`: the router makes a full backup;
 * - `not-set`: it will not until the user sets a security key;
 * - `unsupported`: this firmware has no full backup;
 * - `unknown`: the router did not answer.
 */
export type BackupPassword = 'set' | 'not-set' | 'unsupported' | 'unknown';

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.status === 404;
}

/**
 * Reads `show system backup status` through the browser's own router session, so the answer does not depend on the
 * plugin's backend. An answer without the `password-set` flag, and a 404, mean the firmware lacks the command.
 */
export async function readBackupPassword(rci: PluginRciManager, signal?: AbortSignal): Promise<BackupPassword> {
  try {
    const answer: unknown = await rci.query(
      {path: 'show.system.backup.status'},
      signal === undefined ? undefined : {signal},
    );

    if (isRecord(answer) && typeof answer['password-set'] === 'boolean') {
      return answer['password-set'] ? 'set' : 'not-set';
    }

    return 'unsupported';
  } catch (error: unknown) {
    return isNotFound(error) ? 'unsupported' : 'unknown';
  }
}

/**
 * Sets the router's security key (`system backup password set`) through the browser's own router session. The key goes
 * to the router and nowhere else: it is not stored, not logged and not part of a result. Any error status in the reply
 * and any failed request give `false`; the router's own text is dropped because it may echo the key. A reply without
 * an error status counts as success.
 */
export async function setBackupPassword(rci: PluginRciManager, key: string): Promise<boolean> {
  try {
    const reply: unknown = await rci.query({
      path: 'system.backup.password.set',
      data: {password: key},
      // The status sits next to the command in the raw reply; extraction would cut it off.
      extractData: false,
    });

    if (!isRecord(reply) && !Array.isArray(reply)) {
      return true;
    }

    return !RciResponseHelper.hasErrors(reply);
  } catch {
    return false;
  }
}

/**
 * Asks the router how strong a key is (`system backup password validate`), through the browser's own router session. It
 * sets nothing, and the reply never contains the key. A failed request, an aborted one and an answer that is not a
 * verdict all give null: the strength is then not known, and the user can still try to set the key.
 */
export async function validateBackupPassword(
  rci: PluginRciManager,
  key: string,
  signal?: AbortSignal,
): Promise<KeyStrength | null> {
  try {
    const reply: unknown = await rci.query(
      {path: 'system.backup.password.validate', data: {password: key}},
      signal === undefined ? undefined : {signal},
    );

    return decodeStrength(reply);
  } catch {
    return null;
  }
}
