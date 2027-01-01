import type {ClientNode, Translator} from '@mndw/sdk';
import type {MwsNode, MwsRememberedLink} from '../domain/mws/mws.types';

const SECONDS_IN_DAY = 86_400;
const SECONDS_IN_HOUR = 3600;

/** The memory is read every few minutes, so anything younger reads as this: "a minute ago" is the closest true one. */
const MIN_AGE_SECONDS = 60;

/** The name of the node a client was attached to, or null when the map no longer has that node. */
export type RememberedNodeName = (node: ClientNode) => string | null;

export function rememberedNodeNames(roots: MwsNode[]): RememberedNodeName {
  const extenders = new Map<string, string>();
  let controller: string | null = null;
  const stack = [...roots];

  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.isController) {
      controller = node.name;
    } else if (!node.deleted && node.cid !== null && node.cid !== '') {
      extenders.set(node.cid, node.name);
    }

    stack.push(...node.children.map((link) => link.node));
  }

  return (node) => node.kind === 'controller' ? controller : extenders.get(node.cid) ?? null;
}

/**
 * "3 days ago" in the largest whole unit, at least a minute. The browser's relative time format declines the number
 * ("1 минуту назад", "21 минуту назад"), which the duration format of the page, made for "Uptime", does not.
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

/** "Last time: Wi-Fi, node "Kitchen", 3 days ago". The node is left out when the map has no node of that name. */
export function rememberedText(
  translator: Pick<Translator, 't' | 'locale'>,
  remembered: MwsRememberedLink,
  nodeName: string | null,
): string {
  const ago = agoText(translator.locale, Math.max(MIN_AGE_SECONDS, remembered.ageSeconds));
  const key = `clients.last-${remembered.kind === 'wired' ? 'wired' : 'wifi'}${nodeName === null ? '' : '-node'}`;

  return translator.t(key, {ago, node: nodeName});
}
