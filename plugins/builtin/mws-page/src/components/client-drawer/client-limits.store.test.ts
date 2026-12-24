import {afterEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {
  type ClientLimitsSnapshot,
  abortableDelay,
  buildLimitNodes,
  limitsMatch,
  sameValues,
  snapshotSelectedCids,
} from './client-limits.store';

const CONTROLLER_CID = '11111111-aaaa-4bbb-8ccc-0000000000c0';
const EXTENDER_CID = '11111111-aaaa-4bbb-8ccc-000000000001';
const STALE_CID = '11111111-aaaa-4bbb-8ccc-000000000099';

function makeNode(overrides: Partial<MwsNode> = {}): MwsNode {
  return {
    id: 'node',
    cid: null,
    name: 'Node',
    model: null,
    ip: null,
    mac: '02:7d:4a:91:c3:01',
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: false,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
    ...overrides,
  };
}

function makeSnapshot(storedCids: string[]): ClientLimitsSnapshot {
  return {
    controllerCid: CONTROLLER_CID,
    nodes: [
      {cid: CONTROLLER_CID, name: 'Controller', mac: '02:7d:4a:91:c3:01', isOnline: true},
      {cid: EXTENDER_CID, name: 'Extender', mac: '02:7d:4a:91:c3:10', isOnline: true},
    ],
    storedCids,
    restrictions: [],
  };
}

describe('client limits state functions', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds controller-first node rows and ignores deleted nodes', () => {
    const deleted = makeNode({cid: STALE_CID, deleted: true});
    const extender = makeNode({
      cid: EXTENDER_CID,
      name: 'Extender',
      mac: '02:7d:4a:91:c3:10',
      children: [{type: 'wired', node: deleted}],
    });
    const controller = makeNode({isController: true, name: 'Controller'});

    expect(buildLimitNodes(CONTROLLER_CID, [extender, controller])).toEqual([
      {cid: CONTROLLER_CID, name: 'Controller', mac: '02:7d:4a:91:c3:01', isOnline: true},
      {cid: EXTENDER_CID, name: 'Extender', mac: '02:7d:4a:91:c3:10', isOnline: true},
    ]);
  });

  it('defaults to all live nodes when zone has no entries and drops stale cids from selection', () => {
    expect(snapshotSelectedCids(makeSnapshot([]))).toEqual([CONTROLLER_CID, EXTENDER_CID]);
    expect(snapshotSelectedCids(makeSnapshot([EXTENDER_CID, STALE_CID]))).toEqual([EXTENDER_CID]);
  });

  it('matches selected live node cids independent of order', () => {
    const expected = {zone: [EXTENDER_CID, CONTROLLER_CID], bands: new Map()};

    expect(limitsMatch(makeSnapshot([CONTROLLER_CID, EXTENDER_CID]), expected, '02:7d:4a:91:c3:43')).toBe(true);
    expect(limitsMatch(makeSnapshot([CONTROLLER_CID]), expected, '02:7d:4a:91:c3:43')).toBe(false);
  });

  it('compares cid lists without treating duplicates as equal', () => {
    expect(sameValues([CONTROLLER_CID, EXTENDER_CID], [EXTENDER_CID, CONTROLLER_CID])).toBe(true);
    expect(sameValues([CONTROLLER_CID, CONTROLLER_CID], [CONTROLLER_CID, EXTENDER_CID])).toBe(false);
    expect(sameValues([CONTROLLER_CID, CONTROLLER_CID, EXTENDER_CID], [CONTROLLER_CID, EXTENDER_CID, EXTENDER_CID]))
      .toBe(false);
  });

  it('removes the abort listener when the retry delay expires', async () => {
    vi.useFakeTimers();

    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const delay = abortableDelay(2_000, controller.signal);

    await vi.advanceTimersByTimeAsync(2_000);
    await delay;

    expect(removeListener).toHaveBeenCalledOnce();
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
