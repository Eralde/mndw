import {normalizeFormatterLocale} from '@mndw/sdk-internal/i18n-format';

import type {reviewReasonWords} from '../../../runtime/mgmt-list-schema.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {MgmtError, type UploadResult} from '../../../services/mgmt-client.js';

const KEY = 'settings.plugin-manager.update-all';

/**
 * The short text after a name for each word the daemon sends. A list shows only when every word in it has a text here:
 * a part of the reasons would read as all of them. A word a newer daemon adds leaves the row without reasons. A word
 * the contract gains or renames fails the type check here.
 */
const REASON_TEXT_KEYS = {
  capabilities: `${KEY}-reason-capabilities`,
  backend: `${KEY}-reason-backend`,
  author: `${KEY}-reason-author`,
  source: `${KEY}-reason-source`,
} as const satisfies Record<(typeof reviewReasonWords)[number], string>;

type KnownReason = keyof typeof REASON_TEXT_KEYS;

const isKnownReason = (word: string): word is KnownReason => Object.hasOwn(REASON_TEXT_KEYS, word);

/**
 * Why an offered update needs a review, in the order the daemon sent. Empty when it needs none, or when a word has no
 * text here: a part of the reasons would read as all of them.
 */
export function reviewReasons(item: PluginListEntry): KnownReason[] {
  const sent = item.repositoryUpdate?.reasons ?? [];

  return sent.every(isKnownReason) ? sent : [];
}

/** One plugin the dialog names: its list label and the versions the person saw. */
export interface UpdateAllRow {
  name: string;
  label: string;
  from: string;
  to: string;
  /** Why the update needs a review, in the order the daemon sent; absent unless every reason has a text. */
  reasons?: KnownReason[];
}

export interface UpdateAllPlan {
  /** Updates that one confirmation covers; the staged answer still decides each one. */
  plain: UpdateAllRow[];
  /** Updates the person decides one at a time from the list. */
  review: UpdateAllRow[];
}

/**
 * Splits the offered updates in the order given. A predicted review, or an update already staged and waiting for its
 * decision, is the person's to decide from the list: this button never touches it.
 */
export function planUpdateAll(entries: readonly {item: PluginListEntry; label: string}[]): UpdateAllPlan {
  const plan: UpdateAllPlan = {plain: [], review: []};

  for (const {item, label} of entries) {
    if (item.repositoryUpdate === undefined) {
      continue;
    }

    const row: UpdateAllRow = {name: item.name, label, from: item.version, to: item.repositoryUpdate.version};

    if (item.repositoryUpdate.reviewRequired || item.pendingUpdate !== undefined) {
      const reasons = reviewReasons(item);

      plan.review.push(reasons.length > 0 ? {...row, reasons} : row);
    } else {
      plan.plain.push(row);
    }
  }

  return plan;
}

/** What the row's approve said: `stop` is true when the outcome is unknown and the next plugin must wait. */
export type UpdateAllApproval = {ok: true} | {ok: false; message: string; stop: boolean};

export interface UpdateAllDeps {
  /** The plugin as the manager's list shows it now. */
  current: (name: string) => PluginListEntry | undefined;
  /** True while another operation of the manager works on the plugin. */
  isBusy: (name: string) => boolean;
  /** The repository install call of the single update: it stages the update. */
  stage: (name: string, version: string) => Promise<UploadResult>;
  /** The approve of the single update, with the digest of the staged answer. */
  approve: (name: string, digest: string) => Promise<UpdateAllApproval>;
  /** The single update's decline of a staged update, with its digest: true when it is gone. */
  discard: (name: string, digest: string) => Promise<boolean>;
  /** The text the single update shows for an error of `stage`. */
  describe: (error: unknown) => string;
  /** The text for a plugin that cannot be started at all. */
  refusal: (reason: 'gone' | 'not-offered' | 'busy') => string;
  /** Reads the list again, once updates stay staged. */
  refresh: () => Promise<unknown>;
  /** True once the person closed the dialog or left the page: the run stops before the next plugin. */
  shouldStop: () => boolean;
}

export interface UpdateAllSummary {
  updated: number;
  /** Staged or already waiting, and not approved by this run. */
  review: UpdateAllRow[];
  failed: {row: UpdateAllRow; error: string}[];
  /** Rows after the one that ended the run by an error; zero when the person closed the dialog. */
  notStarted: number;
}

type Step =
  | {kind: 'updated'}
  | {kind: 'review'}
  | {kind: 'failed'; error: string; stop: boolean; download?: boolean};

/** Codes that say the next plugin would fail the same way: the session is gone, the disk is full, no catalog. */
const STOP_CODES: ReadonlySet<string> = new Set([
  'UNAUTHORIZED',
  'STORAGE_FULL',
  'REPOSITORY_UNAVAILABLE',
  'REPOSITORY_NOT_CONFIGURED',
]);

/** Downloads that fail one after the other: the connection is gone, not one archive. */
const DOWNLOADS_FAILED_IN_A_ROW = 2;

function isDownloadFailure(error: unknown): boolean {
  return error instanceof MgmtError && error.code === 'REPOSITORY_DOWNLOAD_FAILED';
}

function stopsRun(error: unknown): boolean {
  if (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')) {
    return true;
  }

  return error instanceof MgmtError && STOP_CODES.has(error.code);
}

async function updateOne(row: UpdateAllRow, deps: UpdateAllDeps): Promise<Step> {
  const refuse = (reason: Parameters<UpdateAllDeps['refusal']>[0]): Step => ({
    kind: 'failed',
    error: deps.refusal(reason),
    stop: false,
  });
  // Staging a plugin that is gone would install it new, and another version than the one shown is not the update the
  // person confirmed; the daemon refuses an offer that moved, but not these two.
  const entry = deps.current(row.name);

  if (entry?.approval !== 'approved') {
    return refuse('gone');
  }

  // Another browser, or an earlier run, already did this very update.
  if (entry.version === row.to) {
    return {kind: 'updated'};
  }

  if (entry.version !== row.from) {
    return refuse('not-offered');
  }

  if (entry.pendingUpdate !== undefined) {
    return {kind: 'review'};
  }

  if (deps.isBusy(row.name)) {
    return refuse('busy');
  }

  let staged: UploadResult;

  try {
    staged = await deps.stage(row.name, row.to);
  } catch (caught) {
    return {
      kind: 'failed',
      error: deps.describe(caught),
      stop: stopsRun(caught),
      download: isDownloadFailure(caught),
    };
  }

  const pending = staged.entry.pendingUpdate;

  // The list was out of date: another browser brought the plugin to the shown version first, so this answer would
  // install it over itself. That stage is this run's own, and the person is not asked about it: it is declined.
  if (
    staged.status === 'update' && pending !== undefined && staged.entry.version === row.to
    && pending.version === row.to
  ) {
    return await deps.discard(row.name, pending.digest) ? {kind: 'updated'} : {kind: 'review'};
  }

  // Only the staged answer for exactly the update that was shown, and only with no review in it, is approved.
  if (
    staged.status !== 'update' || pending === undefined || pending.needsApproval || pending.version !== row.to
    || staged.entry.version !== row.from
  ) {
    return {kind: 'review'};
  }

  const approval = await deps.approve(row.name, pending.digest);

  return approval.ok ? {kind: 'updated'} : {kind: 'failed', error: approval.message, stop: approval.stop};
}

/**
 * Updates the rows one after another: stage the update, and approve it with the digest of that answer when it asks
 * for no review. A failure is collected and the run goes on, unless the next plugin would fail the same way.
 */
export async function runUpdateAll(
  rows: readonly UpdateAllRow[],
  deps: UpdateAllDeps,
  onProgress: (row: UpdateAllRow) => void,
): Promise<UpdateAllSummary> {
  const summary: UpdateAllSummary = {updated: 0, review: [], failed: [], notStarted: 0};
  let unreachable = false;
  let downloadsFailed = 0;

  for (const [index, row] of rows.entries()) {
    if (deps.shouldStop()) {
      break;
    }

    onProgress(row);

    const step = await updateOne(row, deps);

    downloadsFailed = step.kind === 'failed' && step.download === true ? downloadsFailed + 1 : 0;

    if (step.kind === 'updated') {
      summary.updated += 1;
    } else if (step.kind === 'review') {
      summary.review.push(row);
    } else {
      summary.failed.push({row, error: step.error});

      if (step.stop || downloadsFailed >= DOWNLOADS_FAILED_IN_A_ROW) {
        unreachable = step.stop;
        summary.notStarted = rows.length - index - 1;

        break;
      }
    }
  }

  // An update left staged is only on the device so far; the list shows it once it is read again. A plugin left for
  // review or failed may be the other browser's doing: with the list read again, one that is at the shown version
  // now counts as updated, so the summary does not say otherwise.
  if (summary.review.length > 0 || (summary.failed.length > 0 && !unreachable)) {
    await deps.refresh();

    const stillOpen = (row: UpdateAllRow): boolean => {
      if (deps.current(row.name)?.version !== row.to) {
        return true;
      }

      summary.updated += 1;

      return false;
    };

    summary.review = summary.review.filter(stillOpen);
    summary.failed = summary.failed.filter(({row}) => stillOpen(row));
  }

  return summary;
}

type Translate = (key: string, values?: Record<string, unknown>) => string;

/** The reasons as one phrase, a list in the language's own way ("a, b and c"), not the texts glued together. */
export function reasonsText(reasons: readonly KnownReason[], t: Translate, locale: string): string {
  return new Intl.ListFormat(normalizeFormatterLocale(locale), {style: 'narrow', type: 'conjunction'})
    .format(reasons.map((reason) => t(REASON_TEXT_KEYS[reason])));
}

/** A row of the dialog: the name and versions, and the reasons after them when the row has any. */
export function rowText(row: UpdateAllRow, t: Translate, locale: string): string {
  const values = {label: row.label, from: row.from, to: row.to};

  if (row.reasons === undefined) {
    return t(`${KEY}-row`, values);
  }

  return t(`${KEY}-row-reasons`, {...values, reasons: reasonsText(row.reasons, t, locale)});
}

/** The summary as the sentences the dialog and the closing notice show, in the order a person reads them. */
export function summaryMessages(
  summary: UpdateAllSummary,
  t: Translate,
): {headline: string; review: string[]; failures: string[]; notStarted: string | undefined} {
  return {
    headline: t(`${KEY}-summary`, {count: summary.updated}),
    review: summary.review.map((row) => t(`${KEY}-left-for-review`, {label: row.label})),
    failures: summary.failed.map(({row, error}) => t(`${KEY}-failure`, {label: row.label, error})),
    notStarted: summary.notStarted > 0 ? t(`${KEY}-not-started`, {count: summary.notStarted}) : undefined,
  };
}
