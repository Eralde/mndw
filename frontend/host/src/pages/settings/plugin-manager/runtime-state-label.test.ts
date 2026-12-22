// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import {
  type RuntimeReason,
  type RuntimeState,
  backendStatusStateLabel,
  runtimeStateLabel,
} from './runtime-state-label.js';

const {setLocale} = createTestLocaleController();

const labels: readonly {
  state: RuntimeState;
  reason: RuntimeReason | undefined;
  enRow: string;
  ruRow: string;
  enInline: string;
  ruInline: string;
}[] = [
  {
    state: 'unavailable',
    reason: undefined,
    enRow: 'Stopped',
    ruRow: 'Остановлена',
    enInline: 'stopped',
    ruInline: 'остановлен',
  },
  {
    state: 'unavailable',
    reason: 'capacity',
    enRow: 'Waiting for a free slot',
    ruRow: 'Ожидает свободный слот',
    enInline: 'waiting for a free slot',
    ruInline: 'ожидает свободный слот',
  },
  {
    state: 'unavailable',
    reason: 'backoff',
    enRow: 'Restarting after a failure',
    ruRow: 'Перезапускается после сбоя',
    enInline: 'restarting after a failure',
    ruInline: 'перезапускается после сбоя',
  },
  {
    state: 'unavailable',
    reason: 'failed',
    enRow: 'Failed',
    ruRow: 'Ошибка',
    enInline: 'failed',
    ruInline: 'ошибка',
  },
  {
    state: 'maintenance',
    reason: undefined,
    enRow: 'Under maintenance',
    ruRow: 'На обслуживании',
    enInline: 'under maintenance',
    ruInline: 'на обслуживании',
  },
  {
    state: 'disabled',
    reason: undefined,
    enRow: 'Disabled',
    ruRow: 'Отключена',
    enInline: 'disabled',
    ruInline: 'отключён',
  },
  {
    state: 'not-approved',
    reason: undefined,
    enRow: 'Awaiting approval',
    ruRow: 'Ожидает подтверждения',
    enInline: 'awaiting approval',
    ruInline: 'ожидает подтверждения',
  },
  {
    state: 'blocked',
    reason: undefined,
    enRow: 'Blocked',
    ruRow: 'Заблокирована',
    enInline: 'blocked',
    ruInline: 'заблокирован',
  },
  {
    state: 'incompatible',
    reason: undefined,
    enRow: 'Incompatible',
    ruRow: 'Несовместима',
    enInline: 'incompatible',
    ruInline: 'несовместим',
  },
];

describe('backend state labels', () => {
  it.each(labels)('maps $state with reason $reason to both localized forms', async ({
    state,
    reason,
    enRow,
    ruRow,
    enInline,
    ruInline,
  }) => {
    await setLocale('en');

    expect(runtimeStateLabel(state, reason)).toBe(enRow);
    expect(backendStatusStateLabel(state, reason)).toBe(enInline);

    await setLocale('ru');

    expect(runtimeStateLabel(state, reason)).toBe(ruRow);
    expect(backendStatusStateLabel(state, reason)).toBe(ruInline);

    await setLocale('en');
  });
});
