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
 * Whether the firmware has `system backup password set`, by manager. Only an answer that settled the question is kept,
 * so a failed probe is asked again on the next read; the page reads the key state after every key change, and a
 * firmware does not gain the command while the page is open.
 */
const knownCommand = new WeakMap<PluginRciManager, boolean>();

/**
 * Asks the router whether it has the command that sets the security key: a top-level `probe` request, which answers
 * `{found: true|false}`. Null when the router did not give that answer.
 */
async function probeCommand(rci: PluginRciManager, signal?: AbortSignal): Promise<boolean | null> {
  const known = knownCommand.get(rci);

  if (known !== undefined) {
    return known;
  }

  try {
    const answer: unknown = await rci.query(
      {path: 'probe', data: 'system backup password set'},
      signal === undefined ? undefined : {signal},
    );

    if (isRecord(answer) && typeof answer.found === 'boolean') {
      knownCommand.set(rci, answer.found);

      return answer.found;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Reads the security key state through the browser's own router session, so the answer does not depend on the plugin's
 * backend. A probe for `system backup password set` tells a firmware without a full backup from one that has it; only
 * then `show system backup status` says whether the key is set. A probe that fails or answers something else gives
 * `unknown`, never `unsupported`. After a found command, an answer without the `password-set` flag and a 404 on the
 * status mean the firmware lacks the status.
 */
export async function readBackupPassword(rci: PluginRciManager, signal?: AbortSignal): Promise<BackupPassword> {
  const found = await probeCommand(rci, signal);

  if (found === null) {
    return 'unknown';
  }

  if (!found) {
    return 'unsupported';
  }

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
