import type {Translator} from '@mndw/sdk';
import type {LastRun, RunPhase, Status} from './api';
import type {BackupPassword} from '../services/backup-password';

/** Every failure code a run can record (backend/internal/backup/run.go); each has a sentence `run.code.<code>`. */
export const RUN_CODES: readonly string[] = [
  'no-disk',
  'no-password',
  'unsupported-firmware',
  'disk-missing',
  'disk-unsupported',
  'no-space',
  'copy-failed',
  'timeout',
  'no-access',
  'bad-copy',
  'io-error',
  'unsafe-folder',
  'name-collision',
  'previous-copy-active',
];

/** What keeps "Back up now" off, in the order the page names them. */
export type Blocker = 'no-disk' | 'no-password' | 'unsupported' | 'disk-away';

/**
 * What keeps "Back up now" off, or null when it can start. `disk` is the disk's presence as the last successful
 * copies read told it, null when there is no such read.
 */
export function runBlocker(
  status: Status | null,
  password: BackupPassword | null,
  disk: {diskPresent: boolean} | null,
): Blocker | null {
  if (status === null || status.settings.disk === '') {
    return 'no-disk';
  }

  if (password === 'not-set') {
    return 'no-password';
  }

  if (password === 'unsupported') {
    return 'unsupported';
  }

  return disk !== null && !disk.diskPresent ? 'disk-away' : null;
}

export const RUN_PHASES: readonly RunPhase[] = ['preparing', 'copying', 'cleaning'];

export type RunTone = 'success' | 'warning' | 'error';

export interface RunResult {
  tone: RunTone;
  text: string;
}

/** How the last run reads: a confirmed copy is a success, a kept but unconfirmed one a warning, anything else an error. */
export function runTone(last: LastRun): RunTone {
  if (last.ok) {
    return 'success';
  }

  return last.unconfirmed ? 'warning' : 'error';
}

/** The last run's outcome in words. A copy kept after a timeout is a warning: the file exists, the router never said so. */
export function describeLastRun(last: LastRun, i18n: Translator): RunResult {
  const tone = runTone(last);

  if (tone === 'success') {
    return {tone, text: i18n.t('run.ok')};
  }

  if (tone === 'warning') {
    return {tone, text: i18n.t('run.unconfirmed')};
  }

  const code = last.code !== null && RUN_CODES.includes(last.code) ? last.code : 'unknown';
  // The router's own words are only a detail; the sentence stands without them.
  const key = code === 'copy-failed' && last.message !== null ? 'run.code.copy-failed-detail' : `run.code.${code}`;

  return {tone, text: i18n.t(key, {message: last.message ?? ''})};
}
