import type {ParentHistory, ParentNodeHistory, ParentUsage} from '../../api/parent-history-api';
import type {MwsNode} from './mws.types';

/** The extender has to have used its current parent this long before a comparison means anything. */
export const WEAKER_MIN_CURRENT_SECONDS = 10 * 60;
/** Another parent counts as "used before" only after this many minutes in total. */
export const WEAKER_MIN_PREVIOUS_MINUTES = 30;
export const WEAKER_RSSI_GAIN_DB = 10;
export const WEAKER_TXRATE_FACTOR = 2;
export const FLAPPING_WINDOW_SECONDS = 60 * 60;
export const FLAPPING_MIN_EVENTS = 3;

/** One end of the comparison: a parent, with the numbers the extender had (or has) on the link to it. */
export interface ParentHintLink {
  readonly mac: string;
  readonly rssi: number | null;
  readonly txrate: number | null;
}

export interface WeakerThanBeforeHint {
  readonly kind: 'weaker-than-before';
  /** Which comparison fired. When both do, `rssi` wins. */
  readonly basis: 'rssi' | 'txrate';
  /** The parent used before. Its numbers are the median while it was in use. */
  readonly before: ParentHintLink;
  /** The current parent. Its numbers are the median of the last 10 minutes. */
  readonly now: ParentHintLink;
}

export interface FlappingHint {
  readonly kind: 'flapping';
  /** How many parent changes and reconnects were recorded in the last 60 minutes. */
  readonly count: number;
}

export type ParentHint = WeakerThanBeforeHint | FlappingHint;
export type ParentHintKind = ParentHint['kind'];

function collectNodes(roots: readonly MwsNode[]): Map<string, MwsNode> {
  const byMac = new Map<string, MwsNode>();
  const visit = (node: MwsNode): void => {
    if (byMac.has(node.mac)) {
      return;
    }

    byMac.set(node.mac, node);
    node.children.forEach((link) => visit(link.node));
  };

  roots.forEach(visit);

  return byMac;
}

function descendantMacs(node: MwsNode): Set<string> {
  const macs = new Set<string>();
  const visit = (current: MwsNode): void => {
    current.children.forEach((link) => {
      if (!macs.has(link.node.mac)) {
        macs.add(link.node.mac);
        visit(link.node);
      }
    });
  };

  visit(node);

  return macs;
}

interface Candidate {
  readonly usage: ParentUsage;
  readonly gain: number;
}

function bestBy(candidates: readonly Candidate[]): Candidate | undefined {
  return candidates.reduce<Candidate | undefined>(
    (best, candidate) => best === undefined || candidate.gain > best.gain ? candidate : best,
    undefined,
  );
}

function weakerThanBefore(
  extender: MwsNode,
  history: ParentNodeHistory,
  parent: string,
  nodes: ReadonlyMap<string, MwsNode>,
  nowSeconds: number,
): WeakerThanBeforeHint | null {
  if (history.since === 0 || nowSeconds - history.since < WEAKER_MIN_CURRENT_SECONDS) {
    return null;
  }

  const below = descendantMacs(extender);
  const candidates = history.parents.filter((usage) => {
    return usage.mac !== parent
      && usage.mac !== extender.mac
      && usage.minutes >= WEAKER_MIN_PREVIOUS_MINUTES
      && !below.has(usage.mac)
      && nodes.get(usage.mac)?.isOnline === true;
  });
  const currentRssi = history.recent.rssiMedian;
  const currentRate = history.recent.txrateMedian;
  const byRssi = currentRssi === null ? [] : candidates.flatMap((usage): Candidate[] => {
    return usage.rssiMedian !== null && usage.rssiMedian - currentRssi >= WEAKER_RSSI_GAIN_DB
      ? [{usage, gain: usage.rssiMedian - currentRssi}]
      : [];
  });
  const byRate = currentRate === null || currentRate <= 0 ? [] : candidates.flatMap((usage): Candidate[] => {
    return usage.txrateMedian !== null && usage.txrateMedian >= currentRate * WEAKER_TXRATE_FACTOR
      ? [{usage, gain: usage.txrateMedian / currentRate}]
      : [];
  });
  const rssiBest = bestBy(byRssi);
  const best = rssiBest ?? bestBy(byRate);

  if (best === undefined) {
    return null;
  }

  return {
    kind: 'weaker-than-before',
    basis: rssiBest === undefined ? 'txrate' : 'rssi',
    before: {mac: best.usage.mac, rssi: best.usage.rssiMedian, txrate: best.usage.txrateMedian},
    now: {mac: parent, rssi: currentRssi, txrate: currentRate},
  };
}

function flapping(history: ParentHistory, mac: string, nowSeconds: number): FlappingHint | null {
  const since = nowSeconds - FLAPPING_WINDOW_SECONDS;
  const count = history.events.filter((event) => {
    return event.mac === mac && (event.kind === 'parent' || event.kind === 'reconnect') && event.t >= since;
  }).length;

  return count >= FLAPPING_MIN_EVENTS ? {kind: 'flapping', count} : null;
}

/**
 * The hints for each extender, by MAC (an extender without a hint is not in the map). A hint is a guess from past
 * readings, not a fact: the controller only reports the link an extender uses now.
 *
 * Only extenders that are online now and on a wireless link get hints: never the controller, never a wired link, and
 * nothing while the history is not `ok`. `nodes` is the live tree: it tells which MACs are online and who is below
 * the extender.
 */
export function computeParentHints(
  roots: readonly MwsNode[],
  history: ParentHistory | null,
  nowSeconds: number,
): ReadonlyMap<string, readonly ParentHint[]> {
  const hints = new Map<string, readonly ParentHint[]>();

  if (history?.state !== 'ok') {
    return hints;
  }

  const nodes = collectNodes(roots);

  for (const [mac, extender] of nodes) {
    const nodeHistory = history.nodes.get(mac);
    const parent = nodeHistory?.parent ?? null;

    if (extender.isController || !extender.isOnline || nodeHistory?.linkType !== 'wireless' || parent === null) {
      continue;
    }

    const found = [
      weakerThanBefore(extender, nodeHistory, parent, nodes, nowSeconds),
      flapping(history, mac, nowSeconds),
    ].filter((hint): hint is ParentHint => hint !== null);

    if (found.length > 0) {
      hints.set(mac, found);
    }
  }

  return hints;
}
