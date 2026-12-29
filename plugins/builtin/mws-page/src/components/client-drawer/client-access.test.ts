// The rules are a copy of the Clients card's (plugins/builtin/clients-widget/src/components/client-access.ts); the
// card's own test runs the table of cases against the original. Here the copy and its texts are held equal to it.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

const card = (path: string): string => readFileSync(resolve(process.cwd(), '../clients-widget', path), 'utf8');
const cardGroup = (locale: string): Record<string, string> => JSON.parse(card(`i18n/${locale}.json`))['client-dialog'];

// Texts of the dialog that the drawer has under its own keys (name, fixed address, save and its outcomes).
const DIALOG_ONLY = [
  'cancel',
  'clear-name-confirm',
  'clear-name-message',
  'clear-name-title',
  'fixed-ip',
  'fixed-ip-hint',
  'fixed-ip-invalid',
  'fixed-ip-network-unavailable',
  'load-failed',
  'loading',
  'name',
  'name-too-long',
  'no-answer',
  'not-saved',
  'open',
  'retry',
  'save',
  'save-again',
  'save-failed',
  'save-partial',
  'saved',
  'saving',
  'title',
  'unconfirmed',
  'use-current',
];

describe('client access rules, the copy in the client drawer', () => {
  it('is the card\'s file apart from the prefix of the text keys', () => {
    const copy = readFileSync(resolve(process.cwd(), 'src/components/client-drawer/client-access.ts'), 'utf8');

    expect(copy).toBe(card('src/components/client-access.ts').replaceAll('client-dialog.', 'client-access.'));
  });

  it.each([['en', enCatalog], ['ru', ruCatalog]] as const)(
    'has the card\'s text for every key of its group in %s, and no other key',
    (locale, catalog) => {
      const original = cardGroup(locale);

      expect(DIALOG_ONLY.filter((key) => !(key in original))).toEqual([]);

      for (const key of DIALOG_ONLY) {
        delete original[key];
      }

      expect(catalog['client-access']).toEqual(original);
    },
  );
});
