import type {Translator} from '@mndw/sdk';
import type {LastRun, RunPhase} from './api';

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

export const RUN_PHASES: readonly RunPhase[] = ['preparing', 'copying', 'cleaning'];

export type RunTone = 'success' | 'warning' | 'error';

export interface RunResult {
  tone: RunTone;
  text: string;
}

/** The last run's outcome in words. A copy kept after a timeout is a warning: the file exists, the router never said so. */
export function describeLastRun(last: LastRun, i18n: Translator): RunResult {
  if (last.ok) {
    return {tone: 'success', text: i18n.t('run.ok')};
  }

  if (last.unconfirmed) {
    return {tone: 'warning', text: i18n.t('run.unconfirmed')};
  }

  const code = last.code !== null && RUN_CODES.includes(last.code) ? last.code : 'unknown';
  // The router's own words are only a detail; the sentence stands without them.
  const key = code === 'copy-failed' && last.message !== null ? 'run.code.copy-failed-detail' : `run.code.${code}`;

  return {tone: 'error', text: i18n.t(key, {message: last.message ?? ''})};
}
