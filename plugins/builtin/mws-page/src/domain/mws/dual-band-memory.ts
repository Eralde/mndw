import type {MwsMemberRecord} from '../../api/rci.types';

/**
 * A rebooting or unreachable member is listed without `capabilities`, which reads as single-band. Remember the nodes
 * that reported dual-band so the answer does not flip back and forth across polls; an explicit `false` still wins.
 */
export class DualBandMemory {
  private readonly dualBandMacs = new Set<string>();

  public apply(records: readonly MwsMemberRecord[]): MwsMemberRecord[] {
    return records.map((record) => {
      if (record.dualBand) {
        this.dualBandMacs.add(record.mac);

        return record;
      }

      if (record.capabilities['dual-band'] === false) {
        this.dualBandMacs.delete(record.mac);

        return record;
      }

      return this.dualBandMacs.has(record.mac) ? {...record, dualBand: true} : record;
    });
  }
}
