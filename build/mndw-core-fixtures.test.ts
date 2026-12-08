import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_DIRECTORY = resolve(REPO_ROOT, 'contracts/hostproto/fixtures');
const REPLAY_PATH = resolve(REPO_ROOT, 'packages/mndw-core/tests/replay_test.c');

function tableBody(source: string, name: 'DRIVERS' | 'HOST_ONLY'): string {
  const uncommented = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const table = new RegExp(`}\\s*${name}\\[\\]\\s*=\\s*\\{([\\s\\S]*?)\\}\\s*;`).exec(uncommented)?.[1];

  if (table === undefined) {
    throw new Error(`Could not find ${name} table in ${REPLAY_PATH}`);
  }

  return table;
}

function tableNames(source: string, name: 'DRIVERS' | 'HOST_ONLY'): string[] {
  return [...tableBody(source, name).matchAll(/\{\s*"([^"]+)"/g)].map((match) => match[1]);
}

describe('mndw core fixture replay inventory', () => {
  it('maps every host protocol fixture to a driver or host-only reason', () => {
    const fixtures = readdirSync(FIXTURE_DIRECTORY)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -5));
    const source = readFileSync(REPLAY_PATH, 'utf8');
    const replayNames = [...tableNames(source, 'DRIVERS'), ...tableNames(source, 'HOST_ONLY')];
    const fixtureSet = new Set(fixtures);
    const replaySet = new Set(replayNames);
    const missing = fixtures.filter((name) => !replaySet.has(name));
    const stale = replayNames.filter((name) => !fixtureSet.has(name));

    expect(missing, `fixtures without a replay or host-only entry: ${missing.join(', ')}`).toEqual([]);
    expect(stale, `replay entries without a fixture file: ${stale.join(', ')}`).toEqual([]);
  });

  it('requires every guest fixture driver to have a runner', () => {
    const source = readFileSync(REPLAY_PATH, 'utf8');
    const nullDrivers = [...tableBody(source, 'DRIVERS').matchAll(/\{\s*"([^"]+)"\s*,\s*NULL\s*\}/g)].map(
      (match) => match[1],
    );

    expect(nullDrivers, `guest fixtures without a driver: ${nullDrivers.join(', ')}`).toEqual([]);
  });
});
