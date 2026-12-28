import {describe, expect, it} from 'vitest';
import type {MwsMemberRecord} from '../../api/rci.types';
import {mwsNodesFromReply} from '../../test-support/mws-data-test-support';
import {DualBandMemory} from './dual-band-memory';

function poll(capabilities?: Record<string, unknown>): MwsMemberRecord[] {
  return mwsNodesFromReply([{cid: 'c1', mac: 'aa:00:00:00:00:01', ...(capabilities ? {capabilities} : {})}]);
}

describe('DualBandMemory', () => {
  it('keeps a node dual-band while a poll carries no dual-band capability, until it says false', () => {
    const memory = new DualBandMemory();

    expect(memory.apply(poll({'dual-band': true}))[0]?.dualBand).toBe(true);
    expect(memory.apply(poll())[0]?.dualBand).toBe(true);
    expect(memory.apply(poll({'embedded-modem': false}))[0]?.dualBand).toBe(true);
    expect(memory.apply(poll({'dual-band': true}))[0]?.dualBand).toBe(true);
    expect(memory.apply(poll({'dual-band': false}))[0]?.dualBand).toBe(false);
    expect(memory.apply(poll())[0]?.dualBand).toBe(false);
  });

  it('does not make a node dual-band that never reported it', () => {
    const memory = new DualBandMemory();

    expect(memory.apply(poll())[0]?.dualBand).toBe(false);
  });
});
