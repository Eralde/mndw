import type {BackupPassword} from '../services/backup-password';
import type {CopiesAnswer, Status} from './api';

/** Why the header says "Error", in the order the page names them; each has a sentence `status.reason.<reason>`. */
export const ERROR_REASONS = ['backend', 'unsupported', 'no-key', 'disk-away', 'no-space', 'last-failed'] as const;

export type ErrorReason = (typeof ERROR_REASONS)[number];

export type HeaderStatus =
  | {state: 'on' | 'off'; reason: null}
  | {state: 'error'; reason: ErrorReason};

/** What the page knows when it names the state: `down` is a backend that does not answer, and why. */
export interface HeaderInput {
  /** `null` until the first answer, and while the backend is starting. */
  down: 'blocked' | 'unavailable' | 'disabled' | 'not-approved' | 'starting' | null;
  status: Status | null;
  password: BackupPassword | null;
  copies: CopiesAnswer | null;
}

const isLow = (copies: CopiesAnswer | null): boolean => {
  const free = copies?.freeBytes ?? null;
  const needed = copies?.neededBytes ?? null;

  return free !== null && needed !== null && free < needed;
};

/**
 * The one state the header shows. The first problem found wins, so the reason is the one to fix first; with none,
 * the schedule decides. A run that ended with a copy the router did not confirm is a warning in the run card, not an
 * error here. `null` means there is nothing to say yet (no answer, or the backend is starting).
 */
export function headerStatus(input: HeaderInput): HeaderStatus | null {
  if (input.down === 'starting') {
    return null;
  }

  if (input.down !== null) {
    return {state: 'error', reason: 'backend'};
  }

  const {status, password, copies} = input;

  if (status === null) {
    return null;
  }

  if (password === 'unsupported') {
    return {state: 'error', reason: 'unsupported'};
  }

  if (password === 'not-set') {
    return {state: 'error', reason: 'no-key'};
  }

  if (status.settings.disk !== '' && copies !== null && !copies.diskPresent) {
    return {state: 'error', reason: 'disk-away'};
  }

  if (isLow(copies)) {
    return {state: 'error', reason: 'no-space'};
  }

  if (status.last !== null && !status.last.ok && !status.last.unconfirmed) {
    return {state: 'error', reason: 'last-failed'};
  }

  return {state: status.settings.enabled ? 'on' : 'off', reason: null};
}
