import {Injectable, inject} from '@angular/core';
import {Observable, map} from 'rxjs';
import type {RciQuery} from '@mndw/sdk';
import type {RrdTick} from '@mndw/sdk/rrd';
import {type InterfaceReadBatch, interfaceRrd, readBatch} from '@rci-tools/interfaces';
import type {ClockDate} from '../types/rci.types';
import {RCI_MANAGER} from '../tokens';

export interface InterfaceTraffic {
  tx: RrdTick[];
  rx: RrdTick[];
}

type RrdBatch = InterfaceReadBatch<Readonly<Record<string, unknown>>>;

// `interfaceRrd` hands every record reply back as a value, an error reply included, so `readBatch` cannot tell
// the two apart: an error status is found here.
function hasErrorStatus(reply: Readonly<Record<string, unknown>>): boolean {
  const status: unknown = reply.status;

  if (!Array.isArray(status)) { return false; }

  return status.some((entry) => (entry as {status?: unknown} | null)?.status === 'error');
}

function ticksOf(batch: RrdBatch, replies: readonly unknown[], interfaceId: string): RrdTick[] {
  const result = batch.parse(replies).get(interfaceId);

  if (result?.problem !== null) {
    throw new Error(`Interface traffic read failed: ${result?.problem ?? 'no-reply'}`);
  }

  if (hasErrorStatus(result.value)) {
    throw new Error('Interface traffic read failed: device-error');
  }

  const data = result.value.data;

  return Array.isArray(data) ? data as RrdTick[] : [];
}

@Injectable({providedIn: 'root'})
export class RciService {
  private readonly rci = inject(RCI_MANAGER);

  public getDeviceTime(): Observable<ClockDate> {
    const query: RciQuery = {path: 'show.clock.date'};

    return this.rci.queue(query) as Observable<ClockDate>;
  }

  /** The last transmit and receive speed ticks of one interface. Fails when the device or its reply is not usable. */
  public getInterfaceTraffic(interfaceId: string): Observable<InterfaceTraffic> {
    const targets = [{name: interfaceId}];
    // One batch per attribute: a batch keeps one query per interface name, and tx and rx share the name.
    const txBatch = readBatch(interfaceRrd('txspeed'), targets);
    const rxBatch = readBatch(interfaceRrd('rxspeed'), targets);

    return this.rci.queue<Record<string, unknown>>([...txBatch.queries, ...rxBatch.queries] as RciQuery[]).pipe(
      map((replies) => ({
        tx: ticksOf(txBatch, replies.slice(0, txBatch.queries.length), interfaceId),
        rx: ticksOf(rxBatch, replies.slice(txBatch.queries.length), interfaceId),
      })),
    );
  }
}
