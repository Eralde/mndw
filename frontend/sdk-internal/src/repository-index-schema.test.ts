import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

import {describe, expect, it} from 'vitest';

import {
  compatibilityLevelOf,
  createRepositoryIndexSchemaDocument,
  validateRepositoryIndex,
} from './repository-index-schema.js';

const fixtureRoot = join(import.meta.dirname, '../../../contracts/repository/fixtures');
const indexRoot = join(fixtureRoot, 'index');

interface Expected {
  invalid: Record<string, string>;
  unsupported: Record<string, number>;
}

const readJson = (path: string): unknown => {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
};

const fixtureNames = (folder: string): string[] => {
  return readdirSync(join(indexRoot, folder)).sort();
};

const readFixture = (folder: string, filename: string): unknown => {
  return readJson(join(indexRoot, folder, filename));
};

const expected = readJson(join(indexRoot, 'expected.json')) as Expected;

const expectUnknownFieldsAllowed = (value: unknown): void => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return;
  }

  const schema = value as Record<string, unknown>;

  // A record keeps its value schema in additionalProperties; every other object allows unknown fields.
  if (schema.type === 'object' && typeof schema.additionalProperties !== 'object') {
    expect(schema.additionalProperties).toBe(true);
  }

  for (const child of Object.values(schema)) {
    expectUnknownFieldsAllowed(child);
  }
};

describe('repository index corpus', () => {
  it.each(fixtureNames('valid'))('accepts valid fixture %s', (filename) => {
    const result = validateRepositoryIndex(readFixture('valid', filename));

    expect(result.status, JSON.stringify(result)).toBe('ok');
  });

  it.each(fixtureNames('invalid'))('rejects invalid fixture %s with one issue at its path', (filename) => {
    const result = validateRepositoryIndex(readFixture('invalid', filename));

    expect(result.status).toBe('invalid');

    if (result.status === 'invalid') {
      expect(result.issues.map((issue) => issue.path)).toEqual([expected.invalid[filename]]);
    }
  });

  it.each(fixtureNames('unsupported'))('reports unsupported fixture %s as unsupported-format', (filename) => {
    expect(validateRepositoryIndex(readFixture('unsupported', filename))).toEqual({
      status: 'unsupported-format',
      formatVersion: expected.unsupported[filename],
    });
  });

  it('lists exactly the invalid and unsupported fixture files in expected.json', () => {
    expect(Object.keys(expected.invalid).sort()).toEqual(fixtureNames('invalid'));
    expect(Object.keys(expected.unsupported).sort()).toEqual(fixtureNames('unsupported'));
  });
});

describe('repository index JSON Schema', () => {
  const document = createRepositoryIndexSchemaDocument();

  it('allows unknown fields on every object that is not a record', () => {
    expectUnknownFieldsAllowed(document);
  });

  it('keeps the archive record rules and points to the contract for the rest', () => {
    const text = JSON.stringify(document);

    expect(text).toContain('"maximum":10485760');
    expect(text).toContain('"pattern":"^[a-f0-9]{64}$"');
    expect(text).toContain('"pattern":"^\\\\d{4}-\\\\d{2}-\\\\d{2}T\\\\d{2}:\\\\d{2}:\\\\d{2}Z$"');
    expect(document.description).toContain('contracts/repository/api.md');
  });
});

describe('repository compatibility level', () => {
  const cases = readJson(join(fixtureRoot, 'levels.json')) as Array<{sdkVersion: string; level: string | null}>;

  it.each(cases)('maps SDK version "$sdkVersion" to $level', ({sdkVersion, level}) => {
    expect(compatibilityLevelOf(sdkVersion)).toBe(level);
  });
});
