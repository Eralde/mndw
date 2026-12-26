import type {NodeImpact} from '../../domain/mws/node-impact';

type Translate = (key: string, values?: Record<string, unknown>) => string;

/** How many client names a dialog lists before it counts the rest. */
export const IMPACT_CLIENT_NAME_LIMIT = 5;

/** The impact of rebooting or removing a node, as the lines the two dialogs show. */
export interface ImpactText {
  /** "Clients that will lose connection: N"; null when no client is affected. */
  readonly clients: string | null;
  readonly clientNames: readonly string[];
  /** "and N more", when more clients are affected than `clientNames` lists. */
  readonly moreClients: string | null;
  readonly extenders: string | null;
  /** "No clients are connected to it now."; set only when nothing at all is affected. */
  readonly none: string | null;
}

export function impactText(impact: NodeImpact, t: Translate): ImpactText {
  const names = impact.clients.slice(0, IMPACT_CLIENT_NAME_LIMIT).map((client) => client.name);
  const hidden = impact.clients.length - names.length;

  return {
    clients: impact.clients.length === 0 ? null : t('node-impact.clients', {count: impact.clients.length}),
    clientNames: names,
    moreClients: hidden > 0 ? t('node-impact.more', {count: hidden}) : null,
    extenders: impact.extenders.length === 0
      ? null
      : t('node-impact.extenders', {names: impact.extenders.map((extender) => extender.name).join(', ')}),
    none: impact.clients.length === 0 && impact.extenders.length === 0 ? t('node-impact.none') : null,
  };
}

/**
 * The same lines as running text, for the host's confirm dialog: it shows one plain paragraph, so the lines become
 * sentences.
 */
export function impactSentences(text: ImpactText): string[] {
  const sentences: string[] = [];

  if (text.clients !== null) {
    const names = [...text.clientNames, ...(text.moreClients === null ? [] : [text.moreClients])];

    sentences.push(`${text.clients} (${names.join(', ')}).`);
  }

  if (text.extenders !== null) {
    sentences.push(`${text.extenders}.`);
  }

  if (text.none !== null) {
    sentences.push(text.none);
  }

  return sentences;
}
