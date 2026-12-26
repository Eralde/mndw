import type {Translator} from '@mndw/sdk';
import {DASH} from '../../format';
import type {ParentHint, ParentHintLink} from './parent-hints';
import type {MwsNode} from './mws.types';

type HintTranslator = Pick<Translator, 'formatNumber' | 't'>;

/** The name of every node of the forest, by MAC; the history only knows MACs. */
export const nodeNamesByMac = (roots: readonly MwsNode[]): ReadonlyMap<string, string> => {
  const names = new Map<string, string>();
  const stack = [...roots];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node === undefined || names.has(node.mac)) {
      continue;
    }

    names.set(node.mac, node.name);
    node.children.forEach((link) => stack.push(link.node));
  }

  return names;
};

/** A node that is not in the live list (removed, or never seen) shows as its MAC. */
export const nodeNameOrMac = (names: ReadonlyMap<string, string>, mac: string | null): string => {
  return mac === null ? DASH : names.get(mac) ?? mac;
};

/** A reading with the true minus sign, like the RSSI in the event list under it; the unit is in the hint's text. */
const number = (translator: HintTranslator, value: number | null): string => {
  if (value === null) {
    return DASH;
  }

  const rounded = Math.round(value);

  return `${rounded < 0 ? '−' : ''}${translator.formatNumber(Math.abs(rounded))}`;
};

const linkName = (names: ReadonlyMap<string, string>, link: ParentHintLink): string => nodeNameOrMac(names, link.mac);

/** The short text of a hint, for the Alert cell: no names and no readings (the full text is in the drawer). */
export const parentHintShortText = (hint: ParentHint, translator: Pick<Translator, 't'>): string => {
  return translator.t(hint.kind === 'flapping' ? 'history.short-flapping' : 'history.short-weaker');
};

/** The full text of a hint. It says "may" and names the readings it rests on; it is a guess, not a fact. */
export const parentHintText = (
  hint: ParentHint,
  names: ReadonlyMap<string, string>,
  translator: HintTranslator,
): string => {
  if (hint.kind === 'flapping') {
    return translator.t('history.hint-flapping', {count: hint.count});
  }

  if (hint.basis === 'rssi') {
    return translator.t(
      'history.hint-weaker',
      {
        before: linkName(names, hint.before),
        beforeRssi: number(translator, hint.before.rssi),
        nowRssi: number(translator, hint.now.rssi),
        now: linkName(names, hint.now),
      },
    );
  }

  return translator.t(
    'history.hint-weaker-rate',
    {
      before: linkName(names, hint.before),
      beforeRate: number(translator, hint.before.txrate),
      nowRate: number(translator, hint.now.txrate),
      now: linkName(names, hint.now),
    },
  );
};
