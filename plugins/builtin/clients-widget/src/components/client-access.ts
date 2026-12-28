import type {
  ClientAccess,
  ClientSettings,
  ClientSpeedLimit,
  ClientSpeedLimitChange,
  ClientSpeedLimitRange,
  Translator,
} from '@mndw/sdk';

export type SpeedParseError = 'range' | 'decimals';

export type SpeedParse =
  | {readonly kind: 'value'; readonly kbps: number}
  | {readonly kind: 'error'; readonly error: SpeedParseError};

const SPEED_PATTERN = /^(\d+)(?:[.,](\d+))?$/;

export function accessKey(access: ClientAccess | null | undefined): string {
  if (access === null || access === undefined) {
    return '';
  }

  switch (access.kind) {
    case 'permit':
      return 'permit';
    case 'deny':
      return 'deny';
    case 'conform':
      return 'conform';
    case 'policy':
      return `policy:${access.id}`;
    case 'schedule':
      return `schedule:${access.id}`;
    default:
      return '';
  }
}

export function accessChoiceKey(key: string): string {
  return key.startsWith('schedule:') ? 'schedule' : key;
}

export function accessFromKey(key: string): ClientAccess | null {
  if (key === 'permit') {
    return {kind: 'permit'};
  }

  if (key === 'deny') {
    return {kind: 'deny'};
  }

  if (key === 'conform') {
    return {kind: 'conform'};
  }

  if (key.startsWith('policy:') && key.length > 'policy:'.length) {
    return {kind: 'policy', id: key.slice('policy:'.length)};
  }

  if (key.startsWith('schedule:') && key.length > 'schedule:'.length) {
    return {kind: 'schedule', id: key.slice('schedule:'.length)};
  }

  return null;
}

export function accessDraftOf(settings: ClientSettings): string {
  return accessKey(settings.access);
}

export function accessDraftOffered(draft: string, settings: ClientSettings): boolean {
  if (draft.startsWith('policy:')) {
    return settings.policyIds.includes(draft.slice('policy:'.length));
  }

  if (draft.startsWith('schedule:')) {
    return settings.schedules.some(({id}) => id === draft.slice('schedule:'.length));
  }

  return true;
}

export function accessOptionKey(access: ClientAccess | null): string {
  return access === null ? 'schedule' : accessChoiceKey(accessKey(access));
}

export function scheduleIdOf(key: string): string | null {
  return key.startsWith('schedule:') && key.length > 'schedule:'.length ? key.slice('schedule:'.length) : null;
}

export function priorityDraftOf(settings: ClientSettings): string {
  return settings.priority === null || settings.priority === undefined ? '' : String(settings.priority);
}

export function formatSpeedKbps(kbps: number, translator: Translator): string {
  return translator.formatNumber(kbps / 1000, {useGrouping: false});
}

export function parseSpeedText(text: string, range: ClientSpeedLimitRange): SpeedParse {
  const match = SPEED_PATTERN.exec(text.trim());

  if (match === null) {
    return {kind: 'error', error: 'range'};
  }

  const fraction = match[2] ?? '';

  if (fraction.length > 3) {
    return {kind: 'error', error: 'decimals'};
  }

  const whole = Number(match[1]);
  const kbps = whole * 1000 + Number(fraction.padEnd(3, '0'));

  if (!Number.isSafeInteger(kbps) || kbps < range.minKbps || kbps > range.maxKbps) {
    return {kind: 'error', error: 'range'};
  }

  return {kind: 'value', kbps};
}

/** The draft keys of the speed limit: its state, its two rates and its schedule. */
export const SPEED_DRAFT_KEYS = [
  'speed-limit',
  'speed-download',
  'speed-upload',
  'speed-schedule',
  'speed-asymmetric',
] as const;

export type SpeedDraftKey = (typeof SPEED_DRAFT_KEYS)[number];
export type SpeedDraftValues = Readonly<Record<string, string>>;

export type SpeedLimitState = 'unknown' | 'off' | 'on';

function limitedLimit(settings: ClientSettings): Extract<ClientSpeedLimit, {kind: 'limited'}> | null {
  const limit = settings.speedLimit;

  return limit?.kind === 'limited' ? limit : null;
}

export function speedLimitStateOf(settings: ClientSettings): SpeedLimitState {
  const limit = settings.speedLimit;

  if (limit === null || limit === undefined) {
    return 'unknown';
  }

  if (limit.kind === 'none') {
    return 'off';
  }

  return limit.kind === 'limited' ? 'on' : 'unknown';
}

/** The drafts of a stored limit. A plain limit has one value in both rate drafts and an unchecked asymmetric box. */
export function storedSpeedDrafts(
  settings: ClientSettings,
  translator: Translator,
): Readonly<Record<SpeedDraftKey, string>> {
  const limit = limitedLimit(settings);

  if (limit !== null) {
    return {
      'speed-limit': 'on',
      'speed-download': formatSpeedKbps(limit.downloadKbps, translator),
      'speed-upload': formatSpeedKbps(limit.uploadKbps, translator),
      'speed-schedule': limit.schedule ?? '',
      'speed-asymmetric': limit.uploadKbps !== limit.downloadKbps ? '1' : '0',
    };
  }

  return {
    'speed-limit': speedLimitStateOf(settings),
    'speed-download': '',
    'speed-upload': '',
    'speed-schedule': '',
    'speed-asymmetric': '0',
  };
}

export function speedIsAsymmetric(values: SpeedDraftValues): boolean {
  return values['speed-asymmetric'] === '1';
}

function parsedRate(text: string, range: ClientSpeedLimitRange): number | null {
  const parsed = parseSpeedText(text, range);

  return parsed.kind === 'value' ? parsed.kbps : null;
}

/**
 * The change the drafts stand for, null when they are what the device holds. Over a stored limit only the members that
 * differ, except that one field for both directions writes both rates; over none or an unknown one the whole limit.
 */
export function speedChange(
  values: SpeedDraftValues,
  settings: ClientSettings,
  range: ClientSpeedLimitRange,
): ClientSpeedLimitChange | null {
  const stored = limitedLimit(settings);

  if (values['speed-limit'] !== 'on') {
    return values['speed-limit'] === 'off' && stored !== null ? {kind: 'none'} : null;
  }

  const downloadKbps = parsedRate(values['speed-download'] ?? '', range) ?? 0;
  const uploadKbps = speedIsAsymmetric(values) ? parsedRate(values['speed-upload'] ?? '', range) ?? 0 : downloadKbps;
  const schedule = values['speed-schedule'] || null;

  if (stored === null) {
    return {kind: 'limited', downloadKbps, uploadKbps, schedule};
  }

  const download = downloadKbps !== stored.downloadKbps;
  const upload = uploadKbps !== stored.uploadKbps;
  const both = !speedIsAsymmetric(values) && (download || upload);
  const change = {
    ...(download || both ? {downloadKbps} : {}),
    ...(upload || both ? {uploadKbps} : {}),
    ...(schedule !== stored.schedule ? {schedule} : {}),
  };

  return Object.keys(change).length === 0 ? null : {kind: 'limited', ...change};
}

export function speedRangeMessage(range: ClientSpeedLimitRange, translator: Translator): string {
  return translator.t(
    'client-dialog.speed-range',
    {
      min: translator.formatNumber(range.minKbps / 1000, {useGrouping: false}),
      max: translator.formatNumber(range.maxKbps / 1000, {useGrouping: false}),
    },
  );
}

export function speedTextErrorMessage(
  text: string,
  range: ClientSpeedLimitRange,
  translator: Translator,
): string {
  const parsed = parseSpeedText(text, range);

  if (parsed.kind === 'value') {
    return '';
  }

  return parsed.error === 'decimals'
    ? translator.t('client-dialog.speed-decimals')
    : speedRangeMessage(range, translator);
}

export function speedDraftsError(
  values: SpeedDraftValues,
  range: ClientSpeedLimitRange,
  translator: Translator,
): string {
  if ((values['speed-limit'] ?? 'off') !== 'on') {
    return '';
  }

  const download = speedTextErrorMessage(values['speed-download'] ?? '', range, translator);

  if (download !== '') {
    return download;
  }

  return speedIsAsymmetric(values) ? speedTextErrorMessage(values['speed-upload'] ?? '', range, translator) : '';
}
