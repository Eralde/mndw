import type {CloudSettings, CloudState, CopiesAnswer, Status} from './api';
import {copyTimeOfName} from './cloud-text';

export const CLOUD_KEEP_MIN = 1;
export const CLOUD_KEEP_MAX = 30;

/** The scheme, host and port of an address, or null when it is not one. A bare host is read as `https://`. */
export function originOf(address: string): string | null {
  const text = address.trim();

  try {
    return new URL(text.includes('://') ? text : `https://${text}`).origin;
  } catch {
    return null;
  }
}

/**
 * Whether the stored password or secret key still belongs to what the form points at. The backend keeps a stored secret
 * only for the same kind, scheme, host and port (S3: and bucket), so the page asks for it again as soon as one changes.
 */
export function secretIsKept(
  saved: CloudSettings,
  form: {kind: string; url: string; endpoint: string; bucket: string},
): boolean {
  if (saved.kind !== form.kind) {
    return false;
  }

  if (saved.kind === 'webdav') {
    const origin = originOf(form.url);

    return saved.webdav?.passwordSet === true && origin !== null && origin === originOf(saved.webdav.url);
  }

  const origin = originOf(form.endpoint);

  return saved.s3?.secretKeySet === true && origin !== null && origin === originOf(saved.s3.endpoint)
    && form.bucket.trim() === saved.s3.bucket;
}

/**
 * Why "Send now" is off. The backend refuses a send of a copy that is going or sent with one code (`cloud-already`);
 * the page tells the two apart, since "on its way" and "done" ask the user for different things.
 */
export type SendBlocker =
  | 'cloud-off'
  | 'busy'
  | 'cloud-sending'
  | 'cloud-retry'
  | 'cloud-sent'
  | 'cloud-disk-away'
  | 'cloud-no-copy';

/** Whether the last run made a confirmed copy that is newer than `listed`, the newest copy the page has read. */
function newerRunCopy(status: Status, listed: string): boolean {
  const {last} = status;
  const made = last !== null && last.ok && !last.unconfirmed && last.name !== null ? copyTimeOfName(last.name) : null;

  return made !== null && Date.parse(made) > Date.parse(listed);
}

/** Whether the header should warn: the last send failed for good (no retry waits) and no new one is on its way. */
export function cloudFailedForGood(cloud: CloudState): boolean {
  return cloud.settings.enabled && cloud.last !== null && !cloud.last.ok && cloud.pending === null
    && cloud.upload === null;
}

/**
 * Whether "Send now" can work, from what the page knows. `copies` is the list of the chosen disk as of the last good
 * read, or null; with no list the page cannot tell, so the backend's own refusal decides. An attempt that goes
 * (`upload`) is "sending", one that waits for a retry (`pending`) has its own sentence, and a newest copy with a time
 * in the cloud is "sent". With no disk chosen there is nothing to send, and the page need not ask the backend.
 */
export function sendBlocker(status: Status, copies: CopiesAnswer | null): SendBlocker | null {
  const {settings, upload, pending} = status.cloud;

  if (!settings.enabled) {
    return 'cloud-off';
  }

  if (status.settings.disk === '') {
    return 'cloud-no-copy';
  }

  if (status.run.running) {
    return 'busy';
  }

  if (upload !== null) {
    return 'cloud-sending';
  }

  if (pending !== null) {
    return 'cloud-retry';
  }

  if (copies === null) {
    return null;
  }

  if (!copies.diskPresent) {
    return 'cloud-disk-away';
  }

  const newest = copies.copies.filter((copy) => !copy.unconfirmed)
    .reduce<CopiesAnswer['copies'][number] | null>(
      (best, copy) => best === null || copy.time > best.time ? copy : best,
      null,
    );

  if (newest === null) {
    return 'cloud-no-copy';
  }

  // The run that just ended made a copy the list does not hold yet, so the "newest" one is the copy before it: the
  // answer waits for the next read of the list.
  if (newest.cloudAt !== null && newerRunCopy(status, newest.time)) {
    return null;
  }

  return newest.cloudAt === null ? null : 'cloud-sent';
}
