import type {ClientConnection} from '../../api/rci.types';

const LABEL_KEYS: Readonly<Record<ClientConnection, string>> = {
  wired: 'clients.wired',
  wifi: 'clients.wireless',
  unknown: 'clients.unknown',
};

const SHORT_LABEL_KEYS: Readonly<Record<ClientConnection, string>> = {
  wired: 'clients.wired-short',
  wifi: 'clients.wireless-short',
  unknown: 'clients.unknown',
};

const SORT_RANK: Readonly<Record<ClientConnection, number>> = {wired: 0, wifi: 1, unknown: 2};

/** The i18n key of the link text shown for a client; `short` is for the compact table. */
export function connectionLabelKey(connection: ClientConnection, short = false): string {
  return (short ? SHORT_LABEL_KEYS : LABEL_KEYS)[connection];
}

/** Wired first, then Wi-Fi, then clients whose connection the device does not report. */
export function connectionSortRank(connection: ClientConnection): number {
  return SORT_RANK[connection];
}
