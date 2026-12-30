// The MWS page's client drawer has a copy of these rules; its test holds the copy equal to client-access.ts, so a rule
// changed here that the table does not cover still fails there.
import type {ClientAccess, ClientSettings, ClientSpeedLimit} from '@mndw/sdk';
import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import cases from './client-access.cases.json';
import {
  accessChoiceKey,
  accessDraftOffered,
  accessFromKey,
  accessKey,
  formatSpeedKbps,
  parseSpeedText,
  priorityDraftOf,
  scheduleIdOf,
  speedChange,
  speedDraftsError,
  storedSpeedDrafts,
} from './client-access.js';

const en = createTestI18n(enCatalog);
const ru = createTestI18n(ruCatalog, 'ru');
const translators = {en, ru};
const limits = cases.limits as Record<string, ClientSpeedLimit | null>;

function settingsOf(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: '02:7d:4a:91:c3:43',
    name: 'Laptop',
    fixedIp: null,
    lanNetworks: [],
    wifi: null,
    access: null,
    storedSchedule: null,
    priority: null,
    speedLimit: null,
    schedules: cases.schedules,
    policyIds: cases.policyIds,
    readAt: 0,
    ...overrides,
  } as ClientSettings;
}

const withLimit = (name: string): ClientSettings => settingsOf({speedLimit: limits[name]});

/** The table names a draft by its last word: `download` is the draft `speed-download`. */
function draftsOf(short: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(short).flatMap(([key, value]) => value === undefined ? [] : [[`speed-${key}`, value]]),
  );
}

describe('client access rules, the table of cases', () => {
  it.each(cases.parse)('reads "$text" as a speed', (row) => {
    const parsed = parseSpeedText(row.text, cases.range);

    expect(parsed).toEqual('kbps' in row ? {kind: 'value', kbps: row.kbps} : {kind: 'error', error: row.error});
  });

  it.each(cases.format)('shows $kbps kbit/s as $text in $locale', (row) => {
    expect(formatSpeedKbps(row.kbps, translators[row.locale as 'en' | 'ru'])).toBe(row.text);
  });

  it('turns each access into its key and back', () => {
    for (const row of cases.accessKeys) {
      expect(accessKey(row.access as ClientAccess | null)).toBe(row.key);

      if (row.access !== null) {
        expect(accessFromKey(row.key)).toEqual(row.access);
      }
    }

    expect(cases.notAccessKeys.map(accessFromKey)).toEqual(cases.notAccessKeys.map(() => null));
    expect(cases.choiceKeys.map(({key}) => accessChoiceKey(key))).toEqual(cases.choiceKeys.map(({choice}) => choice));
    expect(cases.scheduleIds.map(({key}) => scheduleIdOf(key))).toEqual(cases.scheduleIds.map(({id}) => id));
    expect(cases.priorities.map(({priority}) => priorityDraftOf(settingsOf({priority})))).toEqual(
      cases.priorities.map(({draft}) => draft),
    );
  });

  it.each(cases.offered)('offers $draft: $offered', (row) => {
    expect(accessDraftOffered(row.draft, settingsOf())).toBe(row.offered);
  });

  it.each(cases.stored)('opens $limit with its drafts', (row) => {
    expect(storedSpeedDrafts(withLimit(row.limit), en)).toEqual(draftsOf(row.drafts));
  });

  it.each(cases.change)('sends for $name', (row) => {
    const settings = withLimit(row.stored);
    const drafts = {...storedSpeedDrafts(settings, en), ...draftsOf(row.drafts)};

    expect(speedChange(drafts, settings, cases.range)).toEqual(row.change);
  });

  it.each(cases.errors)('says for $name: "$message"', (row) => {
    expect(speedDraftsError(draftsOf({asymmetric: '0', ...row.drafts}), cases.range, en)).toBe(row.message);
  });

  it.each(cases.errorsRu)('says in Russian: "$message"', (row) => {
    expect(speedDraftsError(draftsOf({asymmetric: '0', ...row.drafts}), cases.range, ru)).toBe(row.message);
  });
});
