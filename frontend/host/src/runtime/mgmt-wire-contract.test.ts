import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pluginStorageLimits} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import {MENU_LIMITS, checkGroupTitle, menuLayoutSchema} from '../layout/menu/menu-layout.js';
import {decodeErrorEnvelope} from '../services/error-envelope.js';
import {
  decodePluginStorageImportResult,
  decodePluginStoragePatchResult,
  decodePluginStorageSnapshot,
  decodePluginStorageStatus,
} from '../services/plugin-storage-schema.js';
import {SHARED_STORAGE_PATCH_BODY_BYTES, SHARED_STORAGE_TOTAL_BYTES} from '../services/plugin-storage-limits.js';
import {
  decodeMgmtList,
  decodeMgmtListEntry,
  decodeMgmtRefused,
  mgmtWireEnumSchemas,
  refusedReasonWords,
  reviewReasonWords,
} from './mgmt-list-schema.js';

interface TitleCase {
  name: string;
  raw: string;
  valid: boolean;
  problem: string;
}

const readFixture = (name: string): unknown => {
  return JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt', name), 'utf8')) as unknown;
};

describe('management wire contract', () => {
  it.each(['list.json'])('decodes %s losslessly', (name) => {
    const fixture = readFixture(name) as {plugins: unknown[]};

    // Zod strips unknown keys, so equality proves every daemon field is modelled.
    expect(decodeMgmtList(fixture)).toEqual(fixture.plugins);
  });

  it('decodes the refused plugins of the list losslessly', () => {
    const fixture = readFixture('list.json') as {refused: unknown[]};

    expect(fixture.refused).toHaveLength(1);
    expect(decodeMgmtRefused(fixture)).toEqual(fixture.refused);
  });

  it('decodes a first install without a backend as pending, not enabled, and without any backend field', () => {
    const fixture = readFixture('list.json') as {plugins: unknown[]};
    const waiting = decodeMgmtList(fixture).find((entry) => entry.name === 'kappa-static');

    expect(waiting).toMatchObject({
      approval: 'pending',
      enabled: false,
      capabilities: ['events:wan'],
      installDigest: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
    });
    expect(waiting?.review).toBeUndefined();
    expect(waiting?.runtime).toBeUndefined();
    expect(waiting?.backend).toEqual({routes: {}});
    expect(waiting?.pendingUpdate).toBeUndefined();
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

    expect(alpha?.removalNote).toBe('Delete the saved server when it is no longer needed.');
    expect(alpha?.names).toEqual({
      en: {
        label: 'Alpha',
        description: 'The alpha page.',
        removalNote: 'Remove the saved server in the router interface.',
      },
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

  it('accepts install digests only on pending first installs', () => {
    const fixture = readFixture('list.json') as {plugins: unknown[]};
    const waiting = decodeMgmtList(fixture).find((entry) => entry.name === 'kappa-static');
    const update = decodeMgmtList(fixture).find((entry) => entry.pendingUpdate !== undefined);

    if (waiting === undefined) {
      throw new Error('the first-install golden is missing');
    }

    if (update?.pendingUpdate === undefined) {
      throw new Error('the staged-update golden is missing');
    }

    const pendingUpdate = update.pendingUpdate;

    expect(waiting?.installDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(() => decodeMgmtListEntry({...waiting, installDigest: 'bad'})).toThrow();
    expect(() => decodeMgmtListEntry({...waiting, approval: 'approved'})).toThrow();
    expect(() => decodeMgmtListEntry({...update, installDigest: 'd'.repeat(64)})).toThrow();
    expect(() =>
      decodeMgmtListEntry({
        ...update,
        pendingUpdate: {
          ...pendingUpdate,
          entry: {...pendingUpdate.entry, installDigest: 'd'.repeat(64)},
        },
      })
    ).toThrow();
  });

  it('keeps event declarations out of capability grants in the golden corpus', () => {
    const entry = decodeMgmtListEntry(readFixture('capability-entry.json'));

    expect(entry.capabilities).toContain('events:wan');
    expect(Object.keys(entry.capabilityGrants ?? {})).not.toContain('events:wan');
  });

  it('pins wire enums to the shared contract', () => {
    const enums = readFixture('enums.json') as Record<
      keyof typeof mgmtWireEnumSchemas | 'reviewReason' | 'refusedReason',
      string[]
    >;

    expect(mgmtWireEnumSchemas.source.options).toEqual(enums.source);
    expect(mgmtWireEnumSchemas.approval.options).toEqual(enums.approval);
    expect(mgmtWireEnumSchemas.runtimeState.options).toEqual(enums.runtimeState);
    expect(mgmtWireEnumSchemas.runtimeReason.options).toEqual(enums.runtimeReason);
    expect(mgmtWireEnumSchemas.activationBlockerReason.options).toEqual(enums.activationBlockerReason);
    expect(mgmtWireEnumSchemas.activationBlockerPrerequisite.options).toEqual(enums.activationBlockerPrerequisite);
    expect(reviewReasonWords).toEqual(enums.reviewReason);
    expect(refusedReasonWords).toEqual(enums.refusedReason);
  });

  it('decodes the golden activation blockers of a blocked service backend', () => {
    const fixture = readFixture('list.json') as {plugins: unknown[]};
    const blocked = decodeMgmtList(fixture).find((entry) => entry.name === 'eta-blocked');

    expect(blocked?.activationBlockers).toEqual([
      {
        capability: 'persistent-rci-session:write',
        reason: 'not-granted',
      },
      {
        capability: 'persistent-rci-session:write',
        reason: 'prerequisite-unavailable',
        prerequisite: 'controller-token',
      },
    ]);
  });

  it('decodes the stored menu losslessly', () => {
    const fixture = readFixture('menu-get.json') as {menu: unknown};

    // Zod strips unknown keys, so equality proves every daemon field is modelled.
    expect(menuLayoutSchema.parse(fixture.menu)).toEqual(fixture.menu);
  });

  it('reads an empty menu answer as no stored layout', () => {
    expect(readFixture('menu-get-empty.json')).toEqual({menu: null});
  });

  it('pins the menu limits to the shared contract', () => {
    expect(MENU_LIMITS).toEqual(readFixture('menu-limits.json'));
  });

  it.each(readFixture('menu-title-cases.json') as TitleCase[])(
    'judges the title like the daemon: $name',
    (testCase) => {
      const check = checkGroupTitle(testCase.raw);

      if (testCase.problem === 'untrimmed') {
        // The host trims what the user types; the daemon refuses what arrives untrimmed.
        expect(check.ok && check.title !== testCase.raw).toBe(true);

        return;
      }

      expect(check.ok ? '' : check.problem).toBe(testCase.problem);
      expect(check.ok && check.title === testCase.raw).toBe(testCase.valid);
    },
  );
});

describe('plugin storage wire contract', () => {
  it('decodes the golden answers without losing a field', () => {
    const get = readFixture('plugin-storage-get.json') as {id: string; entries: Record<string, string>};
    const patch = readFixture('plugin-storage-patch.json') as {id: string; rejected: unknown[]};
    const imported = readFixture('plugin-storage-import.json');

    expect(decodePluginStorageStatus(readFixture('plugin-storage-status.json'))).toEqual({filled: true});
    expect(decodePluginStorageSnapshot(get)).toEqual({id: get.id, entries: new Map(Object.entries(get.entries))});
    expect(decodePluginStoragePatchResult(patch)).toEqual(patch);
    expect(decodePluginStorageImportResult(imported)).toEqual(imported);
  });

  it('reads the codes of the two new refusals as the daemon writes them', () => {
    const stale = decodeErrorEnvelope(readFixture('plugin-storage-stale.json'), '');
    const full = decodeErrorEnvelope(readFixture('plugin-storage-storage-full.json'), '');

    expect([stale.code, full.code]).toEqual(['STALE', 'STORAGE_FULL']);
  });

  it('keeps the limits the host checks equal to the daemon limits', () => {
    const limits = readFixture('plugin-storage-limits.json') as Record<string, number>;

    expect(pluginStorageLimits).toEqual({
      pluginBytes: limits.maxPluginBytes,
      keys: limits.maxKeys,
      keyBytes: limits.maxKeyBytes,
    });
    expect(SHARED_STORAGE_TOTAL_BYTES).toBe(limits.maxTotalBytes);
    expect(SHARED_STORAGE_PATCH_BODY_BYTES).toBe(limits.maxPatchBodyBytes);
  });
});
