import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {decodeMgmtList, decodeMgmtListEntry, mgmtWireEnumSchemas} from './mgmt-list-schema.js';

const readFixture = (name: string): unknown => {
  return JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt', name), 'utf8')) as unknown;
};

describe('management wire contract', () => {
  it.each(['list.json'])('decodes %s losslessly', (name) => {
    const fixture = readFixture(name) as {plugins: unknown[]};

    // Zod strips unknown keys, so equality proves every daemon field is modelled.
    expect(decodeMgmtList(fixture)).toEqual(fixture.plugins);
  });

  it('names what an incompatible hosted plugin lacks', () => {
    const fixture = readFixture('list.json') as {plugins: unknown[]};
    const hosted = decodeMgmtList(fixture).find((entry) => entry.backend.runtime === 'embedded-lua');

    expect(hosted?.backend.runtime).toBe('embedded-lua');
    expect(hosted?.runtime?.compatible).toBe(false);
    expect(hosted?.runtime?.missing).toEqual([
      {name: 'dns', required: 1, supported: 0},
      {name: 'process', required: 2, supported: 1},
    ]);
  });

  it('decodes the translated names mndwd reads from the catalogs', () => {
    const fixture = readFixture('list.json') as {plugins: unknown[]};
    const alpha = decodeMgmtList(fixture).find((entry) => entry.name === 'alpha-page');

    expect(alpha?.names).toEqual({
      en: {label: 'Alpha', description: 'The alpha page.'},
      ru: {label: 'Альфа'},
    });
  });

  it('decodes renamed plugin identities from the management list', () => {
    const fixture = readFixture('list.json') as {plugins: unknown[]};
    const temperature = decodeMgmtList(fixture).find((entry) => entry.name === 'temperature-widget');

    expect(temperature?.renamedFrom).toEqual(['cpu-temp-widget']);
  });

  it('decodes the capability mutation response losslessly', () => {
    const fixture = readFixture('capability-entry.json');

    expect(decodeMgmtListEntry(fixture)).toEqual(fixture);
  });

  it('keeps event declarations out of capability grants in the golden corpus', () => {
    const entry = decodeMgmtListEntry(readFixture('capability-entry.json'));

    expect(entry.capabilities).toContain('events:wan');
    expect(Object.keys(entry.capabilityGrants ?? {})).not.toContain('events:wan');
  });

  it('pins wire enums to the shared contract', () => {
    const enums = readFixture('enums.json') as Record<keyof typeof mgmtWireEnumSchemas, string[]>;

    expect(mgmtWireEnumSchemas.source.options).toEqual(enums.source);
    expect(mgmtWireEnumSchemas.approval.options).toEqual(enums.approval);
    expect(mgmtWireEnumSchemas.runtimeState.options).toEqual(enums.runtimeState);
    expect(mgmtWireEnumSchemas.runtimeReason.options).toEqual(enums.runtimeReason);
    expect(mgmtWireEnumSchemas.activationBlockerReason.options).toEqual(enums.activationBlockerReason);
    expect(mgmtWireEnumSchemas.activationBlockerPrerequisite.options).toEqual(enums.activationBlockerPrerequisite);
  });

  it('decodes the golden activation blockers of a blocked service backend', () => {
    const fixture = readFixture('list.json') as {plugins: unknown[]};
    const blocked = decodeMgmtList(fixture).find((entry) => entry.name === 'eta-blocked');

    expect(blocked?.activationBlockers).toEqual([
      {capability: 'persistent-rci-session:write', reason: 'not-granted'},
      {capability: 'persistent-rci-session:write', reason: 'prerequisite-unavailable',
        prerequisite: 'controller-token'},
    ]);
  });
});
