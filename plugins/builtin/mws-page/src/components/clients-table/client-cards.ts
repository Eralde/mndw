import type {Translator} from '@mndw/sdk';
import {connectionLabelKey} from '../../domain/mws/client-connection';
import type {CardNote} from '../entry-cards';
import {type ClientRow, type SortKey, sortRows} from './clients-rows';
import {type RememberedNodeName, rememberedText} from '../remembered-link';

type CardTranslator = Pick<Translator, 't' | 'locale'>;

/** The orders of the narrow list. The first is the order the table starts in. */
export type ClientOrder = Extract<SortKey, 'name' | 'node' | 'link' | 'ip'>;

export const CLIENT_ORDERS: readonly ClientOrder[] = ['name', 'node', 'link', 'ip'];

export const DEFAULT_CLIENT_ORDER: ClientOrder = 'name';

export interface ClientCard {
  /** The MAC: it stays the same when the client moves to another node. */
  id: string;
  name: string;
  /** False for a client that is not online: the card goes to the second group. */
  online: boolean;
  /** "Cable" or "Wi-Fi"; "Offline" for a client that is not online; null when the device does not say. */
  side: string | null;
  line: string[];
  notes: CardNote[];
  /** What a screen reader says for the whole card. */
  label: string;
}

/** Ties keep the order by name, so each order reads as "by this, then by name". */
export function orderClientRows(rows: ClientRow[], order: ClientOrder, locale?: string): ClientRow[] {
  const byName = sortRows(rows, 'name', 'asc', locale);

  return order === 'name' ? byName : sortRows(byName, order, 'asc', locale);
}

/** The address on the second line: the IP, or the MAC when the search matched only the MAC. */
export function clientAddress(row: ClientRow, search: string): string | null {
  const query = search.trim().toLowerCase();
  const mac = row.client.mac.toLowerCase();
  const matchesMac = query !== '' && mac.includes(query);
  const matchesOther = [row.client.name, row.client.ip, row.node?.name].some((value) => {
    return value?.toLowerCase().includes(query) ?? false;
  });

  return matchesMac && !matchesOther ? row.client.mac : row.client.ip;
}

export function buildClientCard(
  row: ClientRow,
  translator: CardTranslator,
  search: string,
  limitTip: string | null,
  nodeName: RememberedNodeName,
): ClientCard {
  const online = row.node !== null;
  const connection = row.client.connection;
  const side = !online
    ? translator.t('status.offline')
    : connection === 'unknown'
    ? null
    : translator.t(connectionLabelKey(connection, true));
  const address = clientAddress(row, search);
  const line = row.node === null ? [] : [`${translator.t('nodes.via')} ${row.node.name}`];
  const notes: CardNote[] = limitTip === null ? [] : [{kind: 'plain', icon: 'lock', text: limitTip}];

  if (row.node === null && row.remembered !== null) {
    line.push(rememberedText(translator, row.remembered, nodeName(row.remembered.node)));
  }

  // A client that is not online has no address to show; the MAC shows only when the search matched nothing else.
  if (address !== null) {
    line.push(address);
  }

  return {
    id: row.client.mac,
    name: row.client.name,
    online,
    side,
    line,
    notes,
    label: [row.client.name, side, ...line, ...notes.map((note) => note.text)]
      .filter((part): part is string => part !== null)
      .join(', '),
  };
}
