import type {Translator} from '@mndw/sdk';
import type {ApiFailure} from './api';
import {describeScheduleError} from './schedule-text';

/** The field of the settings form an error belongs to; `form` is the form as a whole. */
export type SettingsField = 'disk' | 'subfolder' | 'cron' | 'keepLocal' | 'form';

export interface SettingsProblem {
  field: SettingsField;
  text: string;
}

/** Codes of the settings route (backend/internal/service/settings.go), each with the field it sits in. */
const FIELD_OF_CODE: Readonly<Record<string, SettingsField>> = {
  'bad-subfolder': 'subfolder',
  'bad-keep-local': 'keepLocal',
  'bad-cron': 'cron',
  'bad-disk': 'disk',
  'no-disk': 'disk',
  'disk-missing': 'disk',
  'disk-unsupported': 'disk',
  'unsafe-folder': 'subfolder',
};

export const SETTINGS_ERROR_CODES: readonly string[] = [
  ...Object.keys(FIELD_OF_CODE),
  'no-access',
  'timeout',
  'io-error',
  'bad-request',
  'router-error',
];

/** A refused save as one sentence at the field it concerns, or at the form when no field fits. */
export function describeSettingsFailure(failure: ApiFailure, i18n: Translator): SettingsProblem {
  if (failure.code === 'bad-cron' && failure.schedule !== null) {
    return {field: 'cron', text: describeScheduleError(failure.schedule, i18n)};
  }

  const code = SETTINGS_ERROR_CODES.includes(failure.code) ? failure.code : 'unknown';

  return {field: FIELD_OF_CODE[code] ?? 'form', text: i18n.t(`settings.error.${code}`)};
}
