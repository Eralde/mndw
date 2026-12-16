import type {
  ApiFailure,
  CloudChecked,
  CloudKind,
  CloudLast,
  CloudPending,
  CloudS3,
  CloudSettings,
  CloudState,
  CloudUpload,
  CloudWebDav,
  CopiesAnswer,
  CopyInfo,
  CronFields,
  DayMatch,
  DiskInfo,
  FieldValue,
  LastRun,
  Preview,
  RunPhase,
  RunState,
  ScheduleError,
  Settings,
  Status,
} from './api';

export class DecodeError extends Error {
  constructor(what: string) {
    super(`unexpected backend answer: ${what}`);
    this.name = 'DecodeError';
  }
}

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const record = (value: unknown, what: string): JsonObject => {
  if (!isRecord(value)) {
    throw new DecodeError(what);
  }

  return value;
};

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string') {
    throw new DecodeError(what);
  }

  return value;
};

const optionalText = (value: unknown): string | null => {
  return typeof value === 'string' && value !== '' ? value : null;
};

const num = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DecodeError(what);
  }

  return value;
};

const optionalNum = (value: unknown): number | null => {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

const bool = (value: unknown, what: string): boolean => {
  if (typeof value !== 'boolean') {
    throw new DecodeError(what);
  }

  return value;
};

const list = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) {
    throw new DecodeError(what);
  }

  return value;
};

const RUN_PHASES: readonly string[] = ['preparing', 'copying', 'cleaning'];
const DAY_MATCHES: readonly string[] = ['every', 'dom', 'dow', 'either', 'both'];

function decodeSettings(value: unknown): Settings {
  const body = record(value, 'settings');

  return {
    enabled: bool(body.enabled, 'settings.enabled'),
    cron: text(body.cron, 'settings.cron'),
    keepLocal: num(body.keepLocal, 'settings.keepLocal'),
    disk: text(body.disk, 'settings.disk'),
    subfolder: text(body.subfolder, 'settings.subfolder'),
  };
}

function decodeRun(value: unknown): RunState {
  const body = record(value, 'run');
  const phase = typeof body.phase === 'string' && RUN_PHASES.includes(body.phase) ? body.phase as RunPhase : null;

  return {
    running: bool(body.running, 'run.running'),
    phase,
    elapsedSec: optionalNum(body.elapsedSec) ?? 0,
    retryAt: optionalText(body.retryAt),
  };
}

function decodeLast(value: unknown): LastRun | null {
  if (value === null || value === undefined) {
    return null;
  }

  const body = record(value, 'last');

  return {
    trigger: text(body.trigger, 'last.trigger'),
    startedAt: text(body.startedAt, 'last.startedAt'),
    finishedAt: text(body.finishedAt, 'last.finishedAt'),
    ok: bool(body.ok, 'last.ok'),
    code: optionalText(body.code),
    message: optionalText(body.message),
    durationMs: optionalNum(body.durationMs) ?? 0,
    size: optionalNum(body.size),
    name: optionalText(body.name),
    unconfirmed: body.unconfirmed === true,
  };
}

function decodeCloudSettings(value: unknown): CloudSettings {
  const body = record(value, 'cloud settings');
  const kind = text(body.kind, 'cloud.kind');

  if (kind !== 'webdav' && kind !== 's3') {
    throw new DecodeError('cloud.kind');
  }

  const webdav = isRecord(body.webdav)
    ? {
      url: text(body.webdav.url, 'cloud.webdav.url'),
      user: text(body.webdav.user, 'cloud.webdav.user'),
      passwordSet: body.webdav.passwordSet === true,
    } satisfies CloudWebDav
    : null;
  const s3 = isRecord(body.s3)
    ? {
      endpoint: text(body.s3.endpoint, 'cloud.s3.endpoint'),
      region: text(body.s3.region, 'cloud.s3.region'),
      bucket: text(body.s3.bucket, 'cloud.s3.bucket'),
      accessKey: text(body.s3.accessKey, 'cloud.s3.accessKey'),
      secretKeySet: body.s3.secretKeySet === true,
    } satisfies CloudS3
    : null;

  return {
    enabled: bool(body.enabled, 'cloud.enabled'),
    kind: kind as CloudKind,
    folder: text(body.folder, 'cloud.folder'),
    keepCloud: num(body.keepCloud, 'cloud.keepCloud'),
    noDelete: bool(body.noDelete, 'cloud.noDelete'),
    webdav,
    s3,
  };
}

function decodeCloud(value: unknown): CloudState {
  const body = record(value, 'cloud');
  const remote = record(body.remote, 'cloud.remote');
  const upload: CloudUpload | null = isRecord(body.upload)
    ? {
      name: text(body.upload.name, 'cloud.upload.name'),
      bytes: optionalNum(body.upload.bytes) ?? 0,
      size: optionalNum(body.upload.size) ?? 0,
    }
    : null;
  const pending: CloudPending | null = isRecord(body.pending)
    ? {name: optionalText(body.pending.name), retryAt: text(body.pending.retryAt, 'cloud.pending.retryAt')}
    : null;
  const last: CloudLast | null = isRecord(body.last)
    ? {
      name: text(body.last.name, 'cloud.last.name'),
      ok: bool(body.last.ok, 'cloud.last.ok'),
      code: optionalText(body.last.code),
      remoteStatus: optionalNum(body.last.remoteStatus),
      step: optionalText(body.last.step),
      host: optionalText(body.last.host),
      at: text(body.last.at, 'cloud.last.at'),
    }
    : null;

  return {
    settings: decodeCloudSettings(body.settings),
    upload,
    pending,
    last,
    remote: {
      count: optionalNum(remote.count) ?? 0,
      newest: optionalText(remote.newest),
      warning: optionalText(remote.warning),
    },
  };
}

/** The settings an answer of the save or the disconnect route carries. */
export function decodeCloudAnswer(value: unknown): CloudSettings {
  return decodeCloudSettings(record(value, 'cloud answer').settings);
}

export function decodeCloudChecked(value: unknown): CloudChecked {
  return {warning: optionalText(record(value, 'cloud check answer').warning)};
}

export function decodeStatus(value: unknown): Status {
  const body = record(value, 'status');
  const zone = record(body.zone, 'status.zone');

  return {
    settings: decodeSettings(body.settings),
    cloud: decodeCloud(body.cloud),
    run: decodeRun(body.run),
    last: decodeLast(body.last),
    missed: optionalText(body.missed),
    next: optionalText(body.next),
    zone: {name: text(zone.name, 'zone.name'), known: zone.known === true},
  };
}

export function decodeDisks(value: unknown): DiskInfo[] {
  return list(record(value, 'disks').disks, 'disks.disks').map((item): DiskInfo => {
    const body = record(item, 'disk');

    return {
      uuid: text(body.uuid, 'disk.uuid'),
      label: typeof body.label === 'string' ? body.label : '',
      manufacturer: typeof body.manufacturer === 'string' ? body.manufacturer : '',
      product: typeof body.product === 'string' ? body.product : '',
      fsType: typeof body.fsType === 'string' ? body.fsType : '',
      totalBytes: optionalNum(body.totalBytes) ?? 0,
      freeBytes: optionalNum(body.freeBytes) ?? 0,
      usable: bool(body.usable, 'disk.usable'),
      problem: optionalText(body.problem),
      entware: body.entware === true,
    };
  });
}

export function decodeCopies(value: unknown): CopiesAnswer {
  const body = record(value, 'copies');
  const copies = list(body.copies ?? [], 'copies.copies').map((item): CopyInfo => {
    const copy = record(item, 'copy');

    return {
      name: text(copy.name, 'copy.name'),
      size: optionalNum(copy.size) ?? 0,
      time: text(copy.time, 'copy.time'),
      unconfirmed: copy.unconfirmed === true,
      cloudAt: optionalText(copy.cloudAt),
    };
  });

  return {
    diskPresent: body.diskPresent !== false,
    copies,
    freeBytes: optionalNum(body.freeBytes),
    neededBytes: optionalNum(body.neededBytes),
  };
}

export function decodeSavedSettings(value: unknown): Settings {
  return decodeSettings(record(value, 'settings answer').settings);
}

function decodeFieldValue(value: unknown, what: string): FieldValue {
  if (value === '*') {
    return '*';
  }

  return list(value, what).map((item) => num(item, what));
}

function decodeCronFields(value: unknown): CronFields {
  const body = record(value, 'fields');
  const dayMatch = text(body.dayMatch, 'fields.dayMatch');

  if (!DAY_MATCHES.includes(dayMatch)) {
    throw new DecodeError('fields.dayMatch');
  }

  return {
    minute: decodeFieldValue(body.minute, 'fields.minute'),
    hour: decodeFieldValue(body.hour, 'fields.hour'),
    dom: decodeFieldValue(body.dom, 'fields.dom'),
    month: decodeFieldValue(body.month, 'fields.month'),
    dow: decodeFieldValue(body.dow, 'fields.dow'),
    dayMatch: dayMatch as DayMatch,
  };
}

export function decodeScheduleError(value: unknown): ScheduleError {
  const body = record(value, 'schedule error');

  return {
    field: optionalText(body.field),
    token: optionalText(body.token),
    code: text(body.code, 'schedule error code'),
    min: optionalNum(body.min),
    max: optionalNum(body.max),
    found: optionalNum(body.found),
  };
}

export function decodePreview(value: unknown): Preview {
  const body = record(value, 'preview');

  if (body.ok !== true) {
    return {ok: false, error: decodeScheduleError(body.error)};
  }

  return {
    ok: true,
    fields: decodeCronFields(body.fields),
    next: list(body.next ?? [], 'preview.next').map((item) => text(item, 'preview.next')),
    zone: typeof body.zone === 'string' ? body.zone : '',
    zoneKnown: body.zoneKnown === true,
    notes: list(body.notes ?? [], 'preview.notes').map((item) => text(item, 'preview.notes')),
  };
}

/** The error body of a refused request, tolerant of anything else a gateway may answer. */
export function decodeFailure(status: number, value: unknown): ApiFailure {
  const error = isRecord(value) && isRecord(value.error) ? value.error : {};
  const schedule = isRecord(error.schedule) ? decodeScheduleError(error.schedule) : null;

  return {
    status,
    code: typeof error.code === 'string' ? error.code : 'unknown',
    field: optionalText(error.field),
    schedule,
    remoteStatus: optionalNum(error.remoteStatus),
    step: optionalText(error.step),
    host: optionalText(error.host),
  };
}
