import {describe, expect, it} from 'vitest';
import {enCatalog, goConstants, ruCatalog} from './test-support/catalogs';
import {CLOUD_CODES, CLOUD_STEPS} from './model/cloud-text';
import {ERROR_REASONS, WARNING_REASONS} from './model/header-status';
import {RUN_CODES} from './model/run-text';
import {SETTINGS_ERROR_CODES} from './model/settings-errors';

const flat = (catalog: Record<string, unknown>): Record<string, string> => {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }

  return result;
};

/** The names of the arguments a message uses, plural branches included. */
function placeholders(message: string): string[] {
  const names = new Set<string>();

  for (const match of message.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)) {
    names.add(match[1] ?? '');
  }

  return [...names].sort();
}

describe('the catalogs', () => {
  const en = flat(enCatalog);
  const ru = flat(ruCatalog);

  it('hold the same keys in English and Russian', () => {
    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort());
  });

  it('use the same placeholders in both languages', () => {
    for (const key of Object.keys(en)) {
      expect(placeholders(ru[key] ?? ''), key).toEqual(placeholders(en[key] ?? ''));
    }
  });

  it('call the password the security key, as the router\'s own interface does', () => {
    // The cloud card has its own passwords: the one of the cloud service, which is not the router's key.
    const router = (catalog: Record<string, string>): string[] => {
      return Object.entries(catalog)
        .filter(([key]) => !key.startsWith('cloud.'))
        .map(([, text]) => text);
    };

    expect(router(en).filter((text) => /password/i.test(text))).toEqual([]);
    expect(router(ru).filter((text) => /парол/i.test(text))).toEqual([]);
    expect(en['password.title']).toBe('Security key');
    expect(ru['password.title']).toBe('Ключ безопасности');
  });

  it('describe the plugin in both languages', () => {
    expect(enCatalog.manifest.label).not.toBe('');
    expect(ruCatalog.manifest.label).not.toBe('');
  });

  it('provide the dashboard tile messages in both languages', () => {
    const tileKeys = [
      'tile.label',
      'tile.loading',
      'tile.last',
      'tile.never',
      'tile.running',
      'tile.ok',
      'tile.failed',
      'tile.unconfirmed',
      'tile.missed',
      'tile.backend-unavailable',
      'tile.not-approved',
      'tile.next',
      'tile.open',
    ];

    for (const key of tileKeys) {
      expect(en[key], key).toBeDefined();
      expect(ru[key], key).toBeDefined();
      expect(en[key], key).not.toBe('');
      expect(ru[key], key).not.toBe('');
      expect(en[key], key).not.toMatch(/router/i);
      expect(ru[key], key).not.toMatch(/роутер/i);
    }
  });

  it('capitalizes the standalone missed-run message', () => {
    expect(ru['tile.missed']).toBe('Копия пропущена: {date}');
  });

  it('keeps Russian tile state continuations lower-case', () => {
    for (const key of ['tile.ok', 'tile.failed', 'tile.unconfirmed']) {
      expect(ru[key], key).toBe(ru[key]?.toLowerCase());
    }
  });

  it('name every failure code of a run, with a sentence for the router message', () => {
    expect([...RUN_CODES].sort()).toEqual(goConstants('backup/run.go', 'Code').sort());

    for (const code of RUN_CODES) {
      expect(en[`run.code.${code}`], code).toBeDefined();
    }

    expect(en['run.code.copy-failed-detail']).toContain('{message}');
    expect(en['run.code.unknown']).toBeDefined();
  });

  it('word every state and error reason of the header', () => {
    for (const key of ['on', 'off', 'warning', 'error']) {
      expect(en[`status.${key}`], key).toBeDefined();
    }

    for (const reason of [...ERROR_REASONS, ...WARNING_REASONS]) {
      expect(en[`status.reason.${reason}`], reason).toBeDefined();
    }
  });

  it('name every code of the cloud and every step of an upload', () => {
    expect([...CLOUD_CODES].sort()).toEqual(goConstants('cloud/codes.go', 'Code').sort());

    for (const code of [...CLOUD_CODES, 'cloud-delete-failed-temp', 'bad-cloud-url-s3', 'unknown']) {
      expect(en[`cloud.code.${code}`], code).toBeDefined();
    }

    for (const step of CLOUD_STEPS) {
      expect(en[`cloud.step.${step}`], step).toBeDefined();
    }
  });

  it('name every code the settings route can refuse with', () => {
    const goCodes = goConstants('service/settings.go', 'Problem');

    for (const code of goCodes) {
      expect(SETTINGS_ERROR_CODES, code).toContain(code);
    }

    for (const code of SETTINGS_ERROR_CODES) {
      expect(en[`settings.error.${code}`], code).toBeDefined();
    }
  });
});
