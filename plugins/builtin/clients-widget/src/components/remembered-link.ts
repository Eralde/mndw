import type {ClientNode, MwsSnapshot, Translator} from '@mndw/sdk';
import type {RememberedConnection} from '../services/clients.js';

/** What the mesh calls its nodes, by `cid`; the controller has no `cid` here and its own name. */
export interface NodeNames {
  controller: string | null;
  extenders: ReadonlyMap<string, string>;
}

export const NO_NODE_NAMES: NodeNames = {controller: null, extenders: new Map()};

/** Memory is read every few minutes, so anything younger is shown as this: "a minute ago" is the closest true one. */
const MIN_AGE_SECONDS = 60;

const ICON_OF_KIND: Record<RememberedConnection['kind'], 'wifi' | 'ethernet-port'> = {
  wifi: 'wifi',
  wired: 'ethernet-port',
};

function named(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';

  return trimmed === '' ? null : trimmed;
}

/** A name a person gave, else the model; never an address or an id. */
export function nodeNamesOf(snapshot: MwsSnapshot | null): NodeNames {
  if (snapshot === null) {
    return NO_NODE_NAMES;
  }

  const extenders = new Map<string, string>();

  for (const extender of snapshot.extenders) {
    const name = named(extender.name) ?? named(extender.model);

    if (name !== null) {
      extenders.set(extender.cid, name);
    }
  }

  return {controller: named(snapshot.controller?.name) ?? named(snapshot.controller?.model), extenders};
}

export function sameNodeNames(left: NodeNames, right: NodeNames): boolean {
  return left.controller === right.controller
    && left.extenders.size === right.extenders.size
    && [...left.extenders].every(([cid, name]) => right.extenders.get(cid) === name);
}

function nodeNameOf(names: NodeNames, node: ClientNode): string | null {
  return node.kind === 'controller' ? names.controller : names.extenders.get(node.cid) ?? null;
}

export function rememberedIcon(remembered: RememberedConnection): 'wifi' | 'ethernet-port' {
  return ICON_OF_KIND[remembered.kind];
}

const SECONDS_IN_DAY = 86_400;
const SECONDS_IN_HOUR = 3600;

/**
 * "3 days ago" in the largest whole unit, at least a minute. The browser's relative time format declines the number
 * ("1 минуту назад", "21 минуту назад"), which the duration format of the host, made for "Uptime", does not.
 */
function agoText(locale: string, seconds: number): string {
  const format = new Intl.RelativeTimeFormat(locale, {numeric: 'always', style: 'long'});

  if (seconds >= SECONDS_IN_DAY) {
    return format.format(-Math.floor(seconds / SECONDS_IN_DAY), 'day');
  }

  if (seconds >= SECONDS_IN_HOUR) {
    return format.format(-Math.floor(seconds / SECONDS_IN_HOUR), 'hour');
  }

  return format.format(-Math.floor(seconds / MIN_AGE_SECONDS), 'minute');
}

/** "Last time: Wi-Fi, node “Kitchen”, 3 days ago". The node is left out when it has no name. */
export function rememberedText(
  translator: Translator,
  remembered: RememberedConnection,
  names: NodeNames,
): string {
  const ago = agoText(translator.locale, Math.max(MIN_AGE_SECONDS, remembered.ageSeconds));
  const node = nodeNameOf(names, remembered.node);
  const key = `connection.last.${remembered.kind === 'wired' ? 'wired' : 'wifi'}${node === null ? '' : '-node'}`;

  return translator.t(key, {ago, node});
}
