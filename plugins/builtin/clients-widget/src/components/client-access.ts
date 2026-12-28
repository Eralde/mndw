import type {ClientAccess, ClientSettings, ClientSpeedLimitRange, Translator} from '@mndw/sdk';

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

export function speedDraftOf(settings: ClientSettings, translator: Translator): string {
  const kbps = settings.speedLimitKbps;

  if (kbps === null || kbps === undefined) {
    return 'unknown';
  }

  return kbps === 0 ? 'off' : `on:${formatSpeedKbps(kbps, translator)}`;
}

export function speedDraftOn(text: string): string {
  return `on:${text}`;
}

export function speedTextOf(draft: string): string {
  return draft.startsWith('on:') ? draft.slice('on:'.length) : '';
}

export function speedIsOn(draft: string): boolean {
  return draft.startsWith('on:');
}

export function speedIsUnknown(draft: string): boolean {
  return draft !== 'off' && !draft.startsWith('on:');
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

export function speedErrorCode(draft: string, range: ClientSpeedLimitRange): SpeedParseError | null {
  if (!draft.startsWith('on:')) {
    return null;
  }

  const parsed = parseSpeedText(draft.slice('on:'.length), range);

  return parsed.kind === 'error' ? parsed.error : null;
}

export function speedKbps(draft: string, range: ClientSpeedLimitRange): number {
  if (!draft.startsWith('on:')) {
    return 0;
  }

  const parsed = parseSpeedText(draft.slice('on:'.length), range);

  return parsed.kind === 'value' ? parsed.kbps : 0;
}

export function speedDiffers(draft: string, settings: ClientSettings, range: ClientSpeedLimitRange): boolean {
  const original = settings.speedLimitKbps;

  if (original === null || original === undefined || original === 0) {
    return draft.startsWith('on:');
  }

  if (!draft.startsWith('on:')) {
    return true;
  }

  const parsed = parseSpeedText(draft.slice('on:'.length), range);

  return parsed.kind !== 'value' || parsed.kbps !== original;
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

export function speedErrorMessage(
  draft: string,
  range: ClientSpeedLimitRange,
  translator: Translator,
): string {
  const code = speedErrorCode(draft, range);

  if (code === null) {
    return '';
  }

  return code === 'decimals'
    ? translator.t('client-dialog.speed-decimals')
    : speedRangeMessage(range, translator);
}
