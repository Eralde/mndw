import type {InterfaceStat} from '@rci-tools/interfaces';
import type {Translator} from '@mndw/sdk/svelte';
import type {WanConnection} from '../model/connections.js';

export interface DetailInput {
  readonly conn: WanConnection;
  /** `null` until the counters of this connection have been read. */
  readonly stat: InterfaceStat | null;
  /** The gateway of the default route that leaves through this connection. */
  readonly gateway: string | null;
  /** The name servers learned on this connection. */
  readonly dns: readonly string[];
  readonly format: Translator;
}

/** One line of a details block. `id` is the catalog key `detail.<id>` of its label. */
export interface DetailRow {
  readonly id: string;
  /** The text of the value; `null` hides the row (the device did not report it). */
  readonly value: (input: DetailInput) => string | null;
}

export interface DetailValue {
  readonly id: string;
  readonly value: string;
}
