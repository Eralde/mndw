import type {Translator} from '@mndw/sdk';
import {alertCellText} from '../../domain/mws/node-alert-text';
import {parentHintShortText} from '../../domain/mws/parent-hint-text';
import type {MwsNode} from '../../domain/mws/mws.types';
import {edgeLinkValue, isWirelessBackhaul} from '../mws-graph/link-quality';
import type {CardNote} from '../entry-cards';
import {type NodeRow, sortNodeRows} from './node-rows';

type CardTranslator = Pick<Translator, 'formatNumber' | 't'>;

/** The orders of the narrow list. "tree" is the order of the map: the controller, then each node under its parent. */
export type NodeOrder = 'tree' | 'name' | 'clients' | 'problems';

export const NODE_ORDERS: readonly NodeOrder[] = ['tree', 'name', 'clients', 'problems'];

export const DEFAULT_NODE_ORDER: NodeOrder = 'tree';

/** A list of this many nodes or fewer is short enough to read without a search or an order. */
export const FEW_NODES = 5;

export interface NodeCard {
  id: string;
  name: string;
  online: boolean;
  /** "5 clients"; null for a node that is off and has none. */
  count: string | null;
  /** The facts of the second line, in reading order. */
  line: string[];
  notes: CardNote[];
  /** What a screen reader says for the whole card. */
  label: string;
}

/** Offline first, then the nodes with an alert, then the rest. Hints are information, not faults. */
function urgency(row: NodeRow): number {
  if (!row.node.isOnline) {
    return 0;
  }

  return row.alerts.length > 0 ? 1 : 2;
}

export function orderNodeRows(rows: NodeRow[], order: NodeOrder): NodeRow[] {
  if (order === 'name') {
    return sortNodeRows(rows, 'name', 'asc');
  }

  if (order === 'clients') {
    return sortNodeRows(rows, 'clients', 'desc');
  }

  if (order === 'problems') {
    return rows
      .map((row, index) => ({row, index}))
      .sort((left, right) => urgency(left.row) - urgency(right.row) || left.index - right.index)
      .map(({row}) => row);
  }

  return rows;
}

/** The alert text of a row: the first alert, and +N for the others and for the hints. Empty without alerts. */
export function nodeAlertText(row: NodeRow, t: CardTranslator['t']): string {
  return alertCellText(row.alerts, (key, values) => t(key, values), row.hints.length);
}

/** The first hint, and +N for the others. Empty without hints. */
export function nodeHintText(row: NodeRow, translator: CardTranslator): string {
  const first = row.hints[0];

  if (first === undefined) {
    return '';
  }

  const text = parentHintShortText(first, translator);
  const rest = row.hints.length - 1;

  return rest === 0 ? text : `${text} ${translator.t('alerts.more', {count: rest})}`;
}

function connectionText(node: MwsNode, translator: CardTranslator): string | null {
  if (node.backhaul === null) {
    return null;
  }

  const kind = translator.t(isWirelessBackhaul(node.backhaul) ? 'clients.wireless-short' : 'clients.wired-short');
  const rate = edgeLinkValue(translator, node);

  return rate === null ? kind : `${kind} ${rate}`;
}

function lineOf(node: MwsNode, translator: CardTranslator): string[] {
  if (!node.isOnline) {
    return [translator.t('nodes.offline')];
  }

  if (node.isController) {
    return node.ip === null
      ? [translator.t('nodes.controller')]
      : [translator.t('nodes.controller'), node.ip];
  }

  const line: string[] = [];
  const connection = connectionText(node, translator);

  if (node.parent !== null) {
    line.push(`${translator.t('nodes.via')} ${node.parent.node.name}`);
  }

  if (connection !== null) {
    line.push(connection);
  }

  return line;
}

function notesOf(row: NodeRow, translator: CardTranslator): CardNote[] {
  const notes: CardNote[] = [];

  if (row.alerts.length > 0) {
    notes.push({kind: 'warning', icon: 'circle-alert', text: nodeAlertText(row, translator.t.bind(translator))});
  } else if (row.hints.length > 0) {
    notes.push({kind: 'info', icon: 'info', text: nodeHintText(row, translator)});
  }

  if (row.node.fwUpdateAvailable) {
    notes.push({kind: 'info', icon: 'circle-arrow-up', text: translator.t('nodes.update-available')});
  }

  if (row.node.hasModem) {
    notes.push({kind: 'plain', icon: 'globe', text: translator.t('nodes.modem')});
  }

  return notes;
}

export function buildNodeCard(row: NodeRow, translator: CardTranslator): NodeCard {
  const node = row.node;
  const count = node.isOnline || node.clients.length > 0
    ? translator.t('status.clients', {count: node.clients.length})
    : null;
  const line = lineOf(node, translator);
  const notes = notesOf(row, translator);
  const state = node.isOnline ? translator.t('nodes.online') : null;

  return {
    id: row.id,
    name: node.name,
    online: node.isOnline,
    count,
    line,
    notes,
    label: [node.name, state, count, ...line, ...notes.map((note) => note.text)]
      .filter((part): part is string => part !== null && part !== '')
      .join(', '),
  };
}
