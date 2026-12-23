import {RciResponseHelper} from '@mndw/sdk';
import {parseMwsWlanNetworks} from '../../api/mws-wlan-config';
import type {NodeSettingsNetwork, NodeSettingsNetworks} from '../../services/node-settings.store';

/** Band indexes the page knows, in the order they are shown. */
const KNOWN_BANDS = ['0', '1'];

/** The extender's bands that have a checkbox: `show mws member[].wireless.band[].index`, known indexes only. */
export function settingsBands(memberBands: readonly string[]): string[] {
  return KNOWN_BANDS.filter((band) => memberBands.includes(band));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUsableAnswer(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !RciResponseHelper.hasErrors(value as Record<string, unknown>);
}

/**
 * Ids of the networks that `show mws wlan` reports as switched off by their schedule. Nothing else of the answer is
 * read. A map keyed by network id and a list of entries with an id are both accepted; any other shape means no
 * network is known to be off by schedule.
 */
export function parseScheduledNetworkIds(raw: unknown): ReadonlySet<string> {
  const ids = new Set<string>();

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const source = isRecord(entry) ? entry : {};
      const id = [source.id, source.wlan, source.name].find((value) => typeof value === 'string' && value !== '');

      if (typeof id === 'string' && source['disabled-by-schedule'] === true) {
        ids.add(id);
      }
    }

    return ids;
  }

  if (isRecord(raw)) {
    for (const [id, entry] of Object.entries(raw)) {
      if (isRecord(entry) && entry['disabled-by-schedule'] === true) {
        ids.add(id);
      }
    }
  }

  return ids;
}

/**
 * Turns the `show sc mws wlan` and `show mws wlan` answers into the list the settings show. The first answer carries
 * the Wi-Fi password in clear text: it goes straight into the key-free parser, and a refused read or a parse failure
 * gives the `error` state with no part of the answer. The schedule answer is optional: without it, no network is
 * marked "off by schedule".
 */
export function buildSettingsNetworks(configAnswer: unknown, scheduleAnswer: unknown): NodeSettingsNetworks {
  if (!isUsableAnswer(configAnswer)) {
    return {state: 'error', networks: []};
  }

  try {
    const scheduled = isUsableAnswer(scheduleAnswer) ? parseScheduledNetworkIds(scheduleAnswer) : new Set<string>();
    const networks = parseMwsWlanNetworks(configAnswer).map((network): NodeSettingsNetwork => ({
      id: network.id,
      name: network.ssid ?? network.id,
      status: !network.enabled ? 'off' : scheduled.has(network.id) ? 'schedule' : 'active',
    }));

    return {state: 'ready', networks};
  } catch {
    // The reason is dropped on purpose: it must never carry a part of the answer.
    return {state: 'error', networks: []};
  }
}
