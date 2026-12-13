import {readFileSync} from 'node:fs';
import {createTestI18n} from '@mndw/sdk/testing';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';

export {enCatalog, ruCatalog};

export const en = createTestI18n(enCatalog, 'en');
export const ru = createTestI18n(ruCatalog, 'ru');

/** The string constants a Go file declares with the given name prefix, e.g. `CodeRange = "out-of-range"`. */
export function goConstants(file: string, prefix: string): string[] {
  const source = readFileSync(`backend/internal/${file}`, 'utf8');
  const pattern = new RegExp(`\\b${prefix}[A-Za-z]*\\s*=\\s*"([^"]+)"`, 'g');

  return [...source.matchAll(pattern)].map((match) => match[1] ?? '');
}
