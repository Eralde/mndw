// Shapes of the backend's answers (backend/internal/httpapi/wire.go and schedule/preview.go).

export interface Settings {
  enabled: boolean;
  cron: string;
  keepLocal: number;
  disk: string;
  subfolder: string;
}

export type RunPhase = 'preparing' | 'copying' | 'cleaning';

export interface RunState {
  running: boolean;
  phase: RunPhase | null;
  elapsedSec: number;
  retryAt: string | null;
}

export interface LastRun {
  trigger: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  code: string | null;
  message: string | null;
  durationMs: number;
  size: number | null;
  name: string | null;
  unconfirmed: boolean;
}

export interface Zone {
  name: string;
  known: boolean;
}

export type CloudKind = 'webdav' | 's3';

export interface CloudWebDav {
  url: string;
  user: string;
  passwordSet: boolean;
}

export interface CloudS3 {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKeySet: boolean;
}

/** The cloud settings as the backend reports them: a secret is only ever a "set" flag. */
export interface CloudSettings {
  enabled: boolean;
  kind: CloudKind;
  folder: string;
  keepCloud: number;
  noDelete: boolean;
  /** The block of the chosen kind; null until the cloud is set up. */
  webdav: CloudWebDav | null;
  s3: CloudS3 | null;
}

export interface CloudUpload {
  name: string;
  bytes: number;
  size: number;
}

/** A copy still owed to the cloud, waiting for a retry. The name is missing when the newest copy could not be found. */
export interface CloudPending {
  name: string | null;
  retryAt: string;
}

export interface CloudLast {
  name: string;
  ok: boolean;
  code: string | null;
  remoteStatus: number | null;
  step: string | null;
  host: string | null;
  at: string;
}

export interface CloudRemote {
  count: number;
  /** The name of the newest copy sent to the cloud. */
  newest: string | null;
  /** A code of a warning left by the last upload, such as `cloud-delete-failed`. */
  warning: string | null;
}

export interface CloudState {
  settings: CloudSettings;
  upload: CloudUpload | null;
  pending: CloudPending | null;
  last: CloudLast | null;
  remote: CloudRemote;
}

/** A passed check: the warning it left, such as the account not being allowed to delete; nothing was saved. */
export interface CloudChecked {
  warning: string | null;
}

/**
 * What the cloud form sends: the block of the chosen kind only. An empty `password` or `secretKey` keeps the stored
 * one, which the backend allows only while the kind and the address are the same. The client adds whether it is a
 * save (never tested) or a check (nothing saved).
 */
export interface CloudInput {
  enabled: boolean;
  kind: CloudKind;
  folder: string;
  keepCloud: number;
  noDelete: boolean;
  webdav?: {url: string; user: string; password: string};
  s3?: {endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string};
}

export interface Status {
  settings: Settings;
  cloud: CloudState;
  run: RunState;
  last: LastRun | null;
  missed: string | null;
  next: string | null;
  zone: Zone;
}

export interface DiskInfo {
  uuid: string;
  label: string;
  manufacturer: string;
  product: string;
  fsType: string;
  totalBytes: number;
  freeBytes: number;
  usable: boolean;
  problem: string | null;
  entware: boolean;
}

export interface CopyInfo {
  name: string;
  size: number;
  time: string;
  unconfirmed: boolean;
  /** When the copy reached the cloud; null when it is not there. */
  cloudAt: string | null;
}

export interface CopiesAnswer {
  diskPresent: boolean;
  copies: CopyInfo[];
  /** The disk's free space and what a run wants there; null while the disk is away. */
  freeBytes: number | null;
  neededBytes: number | null;
}

/** One parsed cron field: every value (`*`) or the values it selects, ascending. */
export type FieldValue = '*' | number[];

export type DayMatch = 'every' | 'dom' | 'dow' | 'either' | 'both';

export interface CronFields {
  minute: FieldValue;
  hour: FieldValue;
  dom: FieldValue;
  month: FieldValue;
  dow: FieldValue;
  dayMatch: DayMatch;
}

/** What is wrong with a cron text, as data; the page words it. */
export interface ScheduleError {
  field: string | null;
  token: string | null;
  code: string;
  min: number | null;
  max: number | null;
  found: number | null;
}

export type Preview =
  | {ok: true; fields: CronFields; next: string[]; zone: string; zoneKnown: boolean; notes: string[]}
  | {ok: false; error: ScheduleError};

/** A refused request: the HTTP status and the backend's error body. */
export interface ApiFailure {
  status: number;
  code: string;
  field: string | null;
  schedule: ScheduleError | null;
  /** What a refused cloud check or upload says about the server; null for every other failure. */
  remoteStatus: number | null;
  step: string | null;
  host: string | null;
}

export type Reply<T> = {ok: true; value: T} | {ok: false; failure: ApiFailure};
