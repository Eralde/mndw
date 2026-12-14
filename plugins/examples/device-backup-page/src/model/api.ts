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

export interface Status {
  settings: Settings;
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
}

export type Reply<T> = {ok: true; value: T} | {ok: false; failure: ApiFailure};
