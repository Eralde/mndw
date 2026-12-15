import type {Translator} from '@mndw/sdk';
import type {CloudLast, CloudState, Zone} from './api';
import {formatInstant, formatSize} from './format';

/**
 * Every code the cloud routes and the cloud state use (backend/internal/cloud/codes.go); each has a sentence
 * `cloud.code.<code>`. The upload and check codes, the settings codes and the "Send now" refusals share one list.
 */
export const CLOUD_CODES: readonly string[] = [
  'cloud-auth',
  'cloud-forbidden',
  'cloud-not-found',
  'cloud-full',
  'cloud-region',
  'cloud-moved',
  'cloud-tls',
  'cloud-no-roots',
  'cloud-exists',
  'cloud-clock',
  'cloud-server',
  'cloud-dns',
  'cloud-unreachable',
  'cloud-timeout',
  'cloud-bad-size',
  'cloud-disk-away',
  'cloud-read-failed',
  'cloud-no-copy',
  'cloud-off',
  'cloud-already',
  'busy',
  'cloud-delete-failed',
  'cloud-delete-refused',
  'cloud-list-too-big',
  'bad-cloud-kind',
  'bad-cloud-url',
  'bad-cloud-user',
  'bad-cloud-password',
  'bad-cloud-region',
  'bad-cloud-bucket',
  'bad-cloud-key',
  'bad-cloud-folder',
  'bad-keep-cloud',
];

/** The steps of an upload a failure can name (backend/internal/cloud/remote.go); each has `cloud.step.<step>`. */
export const CLOUD_STEPS: readonly string[] = ['mkcol', 'put', 'size', 'move', 'stat', 'list', 'delete', 'open'];

export interface CloudFailureText {
  text: string;
  /** The step, the server's answer and the host, when the backend named them; empty otherwise. */
  detail: string;
}

interface Failing {
  code: string | null;
  remoteStatus: number | null;
  step: string | null;
  host: string | null;
}

/**
 * A failed check, upload or refusal in words. With "do not delete in the cloud" a key that may not delete fails only
 * on a leftover temporary file, not on old copies, so that code gets its own sentence.
 */
export function describeCloudFailure(failure: Failing, noDelete: boolean, i18n: Translator): CloudFailureText {
  const code = failure.code !== null && CLOUD_CODES.includes(failure.code) ? failure.code : 'unknown';
  const key = code === 'cloud-delete-failed' && noDelete ? 'cloud.code.cloud-delete-failed-temp' : `cloud.code.${code}`;
  const detail: string[] = [];

  if (failure.step !== null && CLOUD_STEPS.includes(failure.step)) {
    detail.push(i18n.t('cloud.detail.step', {step: i18n.t(`cloud.step.${failure.step}`)}));
  }

  if (failure.remoteStatus !== null) {
    detail.push(i18n.t('cloud.detail.status', {status: failure.remoteStatus}));
  }

  if (failure.host !== null) {
    detail.push(i18n.t(code === 'cloud-moved' ? 'cloud.detail.moved' : 'cloud.detail.host', {host: failure.host}));
  }

  return {text: i18n.t(key), detail: detail.join(' · ')};
}

/** The time in a copy's name (`…_2026-12-12T20-23-06.813Z`), as an ISO instant; null when the name has none. */
export function copyTimeOfName(name: string): string | null {
  const match = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(name);

  return match === null ? null : `${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`;
}

export type CloudTone = 'warning' | 'error';

export interface CloudLine {
  /** What is in the cloud: "7 copies, newest Dec 13, 2026, 03:31". */
  summary: string;
  /** The bytes of the send that goes on: "4.1 kB of 8.2 kB"; null when none does. */
  progress: string | null;
  /** What the last send did, when it has something to say: a retry or a failure, and why. */
  outcome: {tone: CloudTone; text: string; reason: string; detail: string} | null;
  /** A warning the last upload left, such as old copies it could not delete. */
  warning: string | null;
}

const failedLast = (last: CloudLast | null): last is CloudLast => last !== null && !last.ok;

/** The run card's cloud line, or null while the cloud is off and nothing was ever sent. */
export function describeCloudLine(cloud: CloudState, zone: Zone, i18n: Translator): CloudLine | null {
  const {settings, upload, pending, last, remote} = cloud;

  if (!settings.enabled && remote.count === 0) {
    return null;
  }

  const newestTime = remote.newest === null ? null : copyTimeOfName(remote.newest);
  const summary = remote.count === 0
    ? i18n.t('cloud.run.none')
    : newestTime === null
    ? i18n.t('cloud.run.summary', {count: remote.count})
    : i18n.t('cloud.run.summary-newest', {count: remote.count, time: formatInstant(newestTime, zone, i18n)});
  const failure = failedLast(last) ? describeCloudFailure(last, settings.noDelete, i18n) : null;
  let outcome: CloudLine['outcome'] = null;

  // While a send goes on, its progress is the news; the failure of the one before it waits until it ends.
  if (upload === null && pending !== null) {
    outcome = {
      tone: 'warning',
      text: i18n.t('cloud.run.retry', {time: formatInstant(pending.retryAt, zone, i18n)}),
      reason: failure?.text ?? '',
      detail: failure?.detail ?? '',
    };
  } else if (upload === null && failure !== null) {
    outcome = {tone: 'error', text: i18n.t('cloud.run.failed'), reason: failure.text, detail: failure.detail};
  }

  const warning = remote.warning === null
    ? null
    : describeCloudFailure({code: remote.warning, remoteStatus: null, step: null, host: null}, settings.noDelete, i18n)
      .text;

  const progress = upload === null
    ? null
    : i18n.t('cloud.run.progress', {sent: formatSize(upload.bytes, i18n), total: formatSize(upload.size, i18n)});

  return {summary, progress, outcome, warning};
}
