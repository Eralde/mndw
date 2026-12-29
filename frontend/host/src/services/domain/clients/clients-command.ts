import {type RciManager, type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {firstValueFrom} from 'rxjs';

type ClientRci = Pick<RciManager, 'queue'>;
type RecordValue = Record<string, unknown>;

export const DEVICE_LIST_PROBE_QUERY: RciQuery = {path: 'probe', data: 'show device-list'};
export const DEVICE_LIST_QUERY: RciQuery = {path: 'show.device-list'};
export const HOTSPOT_QUERY: RciQuery = {path: 'show.ip.hotspot'};

export interface SelectedClientsCommand {
  readonly source: 'device-list' | 'hotspot';
  readonly query: RciQuery;
}

export interface ClientsCommandReply extends SelectedClientsCommand {
  readonly reply: unknown;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isDeviceListAvailable(reply: unknown): boolean {
  return isRecord(reply) && reply.found === true && reply.permitted === true;
}

/** One command chooser belongs to one auth session. Create a new instance when the session changes. */
export class ClientsCommand {
  private probe: Promise<boolean> | null = null;

  constructor(private readonly rci: ClientRci) {}

  public async select(): Promise<SelectedClientsCommand> {
    let deviceListAvailable = false;

    try {
      deviceListAvailable = await this.probeDeviceList();
    } catch {
      // A failed probe says nothing about firmware support; retry it on the next read.
    }

    return deviceListAvailable
      ? {source: 'device-list', query: DEVICE_LIST_QUERY}
      : {source: 'hotspot', query: HOTSPOT_QUERY};
  }

  public async request(): Promise<ClientsCommandReply> {
    const command = await this.select();
    const replies = await firstValueFrom(
      this.rci.queue<Record<string, unknown>, readonly RciQuery[]>([command.query]),
    );

    if (!Array.isArray(replies) || replies.length !== 1) {
      throw new Error('Client list command returned no result.');
    }

    return {...command, reply: replies[0]};
  }

  private probeDeviceList(): Promise<boolean> {
    if (this.probe !== null) {
      return this.probe;
    }

    const pending = firstValueFrom(
      this.rci.queue<Record<string, unknown>, readonly RciQuery[]>([DEVICE_LIST_PROBE_QUERY]),
    )
      .then((replies) => {
        if (!Array.isArray(replies) || replies.length !== 1) {
          throw new Error('Device-list probe returned no result.');
        }

        const reply: unknown = replies[0];

        if (!isRecord(reply)) {
          throw new Error('Device-list probe returned an invalid result.');
        }

        if (Object.keys(RciResponseHelper.getErrors(reply)).length > 0) {
          throw new Error('Device-list probe failed.');
        }

        return isDeviceListAvailable(reply);
      })
      .catch((error: unknown) => {
        if (this.probe === pending) {
          this.probe = null;
        }

        throw error;
      });

    this.probe = pending;

    return pending;
  }
}
