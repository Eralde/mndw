import type {RepositoryCatalog, RepositoryResult} from '../../../services/repository-schema.js';

const KEY = 'settings.plugin-manager.catalog.state';

/** The part of the status or catalog payload that decides what the state header says. */
export type RepositoryStateInput = Pick<RepositoryCatalog, 'result' | 'stale' | 'expiresAt'>;

export interface RepositoryStateLine {
  /** A catalog message key; the view translates it. */
  key: string;
  tone: 'info' | 'warning' | 'danger';
}

export interface RepositoryStateView {
  /** What the last check found, or nothing when the check went well. */
  notice: RepositoryStateLine | undefined;
  /** The stored copy the list comes from, with the date the view puts in `{date}`. */
  copy: (RepositoryStateLine & {date: string}) | undefined;
  /** False when there is nothing to list: no repository, or no verified copy and no good check. */
  showCatalog: boolean;
  /** True when the notice names a problem the repository address or key may have caused: the notice then offers the setting. */
  pointsToSetting: boolean;
}

const NOTICE_KEYS: Record<Exclude<RepositoryResult, 'ok'>, string> = {
  'never': `${KEY}.never`,
  'not-configured': `${KEY}.not-configured`,
  'unreachable': `${KEY}.unreachable`,
  'tls-roots-missing': `${KEY}.tls-roots-missing`,
  'clock-not-set': `${KEY}.clock-not-set`,
  'bad-signature': `${KEY}.bad-signature`,
  'invalid': `${KEY}.invalid`,
  'unsupported-format': `${KEY}.unsupported-format`,
  'older-than-seen': `${KEY}.older-than-seen`,
};

/** Results the address or the key can cause. The rest are a missing package, a wrong clock, an old host, or no check at all. */
const POINTS_TO_SETTING: ReadonlySet<RepositoryResult> = new Set([
  'not-configured',
  'unreachable',
  'bad-signature',
  'invalid',
  'older-than-seen',
]);

/** Results that are neither a good check nor the plain absence of one: the repository was reached and not trusted, or not reached. */
const NOT_A_FAILURE: ReadonlySet<RepositoryResult> = new Set(['ok', 'never', 'not-configured']);

/** True when the last check ended with a result that names a problem, the same results the catalog notice explains. */
export function isCheckFailure(result: RepositoryResult): boolean {
  return !NOT_A_FAILURE.has(result);
}

/**
 * What the catalog block says about the repository. A verified copy is stored exactly when `expiresAt` is set, so a
 * check that failed still leaves the list, and the copy line gives its date: `expiresAt` is the one date of the copy
 * the daemon reports.
 */
export function repositoryStateView(state: RepositoryStateInput): RepositoryStateView {
  const hasCopy = state.expiresAt !== null;
  const showCatalog = state.result === 'ok' || hasCopy;

  const copy = ((): RepositoryStateView['copy'] => {
    if (state.expiresAt === null) {
      return undefined;
    }

    if (state.stale) {
      return {key: `${KEY}.stale`, tone: 'warning', date: state.expiresAt};
    }

    // After a switch the stored copy is gone, and a fresh `ok` needs no remark about the copy.
    return state.result === 'ok' || state.result === 'never' || state.result === 'not-configured'
      ? undefined
      : {key: `${KEY}.copy-valid-until`, tone: 'info', date: state.expiresAt};
  })();

  if (state.result === 'ok') {
    return {notice: undefined, copy, showCatalog, pointsToSetting: false};
  }

  const tone = state.result === 'never' || state.result === 'not-configured'
    ? 'info'
    : hasCopy
    ? 'warning'
    : 'danger';

  return {
    notice: {key: NOTICE_KEYS[state.result], tone},
    copy,
    showCatalog,
    pointsToSetting: POINTS_TO_SETTING.has(state.result),
  };
}
