import type {Translator} from '@mndw/sdk';
import type {BandLoadResult, NodeLoadResult} from '../../domain/mws/airtime-load';
import type {MwsBackhaul, MwsNode} from '../../domain/mws/mws.types';
import {DASH, formatRate, formatRssi, formatSpeed} from '../../format';

export type LinkQuality = 'good' | 'fair' | 'weak' | 'unknown';

export interface RssiThresholds {
  readonly good: number;
  readonly fair: number;
}

export const DEFAULT_RSSI_THRESHOLDS: RssiThresholds = {good: -55, fair: -70};
export const WIRED_GOOD_SPEED = 1000;
export const WIRED_FAIR_SPEED = 100;

function present(value: unknown): boolean {
  return value !== null && value !== undefined;
}

/** The Nodes tab rule: an access point or any wireless backhaul field marks a wireless link. */
export function isWirelessBackhaul(backhaul: MwsBackhaul | null): boolean {
  return backhaul !== null
    && (present(backhaul.ap) || present(backhaul.mode) || present(backhaul.txrate) || present(backhaul.rssi)
      || present(backhaul.security));
}

export function edgeType(node: MwsNode): 'wired' | 'wireless' {
  return isWirelessBackhaul(node.backhaul) ? 'wireless' : 'wired';
}

/** The radio a wireless backhaul runs on; Keenetic names sub-interfaces after their radio. */
export function backhaulRadio(backhaul: MwsBackhaul | null): 'WifiMaster0' | 'WifiMaster1' | null {
  const radio = backhaul?.ap ?? null;

  if (radio === null) {
    return null;
  }

  if (radio.startsWith('WifiMaster1/')) {
    return 'WifiMaster1';
  }

  if (radio.startsWith('WifiMaster0/')) {
    return 'WifiMaster0';
  }

  return null;
}

export function linkQuality(node: MwsNode, thresholds: RssiThresholds = DEFAULT_RSSI_THRESHOLDS): LinkQuality {
  const backhaul = node.backhaul;

  if (backhaul === null) {
    return 'unknown';
  }

  if (edgeType(node) === 'wireless') {
    const rssi = backhaul.rssi;

    if (rssi === null || !Number.isFinite(rssi)) {
      return 'unknown';
    }

    if (rssi >= thresholds.good) {
      return 'good';
    }

    if (rssi >= thresholds.fair) {
      return 'fair';
    }

    return 'weak';
  }

  if (backhaul.speed === null) {
    return 'unknown';
  }

  const speed = Number(backhaul.speed.trim());

  if (!Number.isFinite(speed) || speed <= 0) {
    return 'unknown';
  }

  if (speed >= WIRED_GOOD_SPEED) {
    return 'good';
  }

  if (speed >= WIRED_FAIR_SPEED) {
    return 'fair';
  }

  return 'weak';
}

function includeSegment(segments: string[], value: string | null | undefined): void {
  if (value !== null && value !== undefined && value !== '' && value !== '—') {
    segments.push(value);
  }
}

/** The rate shown next to a link, matching the Nodes tab, or null when there is none. */
export function edgeLinkValue(translator: Pick<Translator, 'formatNumber'>, node: MwsNode): string | null {
  const backhaul = node.backhaul;

  if (backhaul === null) {
    return null;
  }

  const value = isWirelessBackhaul(backhaul)
    ? formatRate(translator, backhaul.txrate)
    : formatSpeed(translator, backhaul.speed);

  return value === DASH ? null : value;
}

/**
 * The link values the Nodes tab prints in its "Connection" column, one per entry, unknown ones left out:
 * rate and standard for Wi-Fi; speed, duplex and port for a cable.
 */
export function backhaulLinkValues(translator: Pick<Translator, 'formatNumber'>, backhaul: MwsBackhaul): string[] {
  const values = isWirelessBackhaul(backhaul)
    ? [formatRate(translator, backhaul.txrate), backhaul.mode]
    : [formatSpeed(translator, backhaul.speed), backhaul.duplex, backhaul.portLabel];

  return values.filter((value): value is string => value !== null && value !== DASH);
}

export function edgeTooltip(
  translator: Pick<Translator, 't' | 'formatNumber'>,
  node: MwsNode,
): string {
  const backhaul = node.backhaul;
  const segments: string[] = [
    edgeType(node) === 'wireless' ? translator.t('graph.wireless') : translator.t('graph.wired'),
  ];

  if (backhaul === null) {
    return segments[0];
  }

  if (edgeType(node) === 'wireless') {
    includeSegment(segments, formatRssi(translator, backhaul.rssi));
    includeSegment(segments, formatRate(translator, backhaul.txrate));
    includeSegment(segments, backhaul.mode);
  } else {
    includeSegment(segments, formatSpeed(translator, backhaul.speed));
    includeSegment(
      segments,
      backhaul.duplex === null || backhaul.duplex === ''
        ? null
        : `${backhaul.duplex} ${translator.t('graph.duplex')}`,
    );
  }

  return segments.join(' · ');
}

function loadValueText(translator: Pick<Translator, 't'>, result: BandLoadResult | undefined): string {
  if (result === undefined || result.kind === 'no-data') {
    return DASH;
  }

  if (result.kind === 'too-little') {
    return translator.t('graph.load-too-little');
  }

  return `${Math.round(result.average)}%`;
}

/** The busier band's line: its value and band in the higher mode. */
export function higherLoadLine(translator: Pick<Translator, 't'>, load: NodeLoadResult): string {
  const value = loadValueText(translator, load.worst);

  if (load.worst.kind !== 'data') {
    return value;
  }

  const fiveGhzIsBusier = load.wifi5.kind === 'data'
    && (load.wifi24.kind !== 'data' || load.wifi5.average > load.wifi24.average);
  const band = translator.t(fiveGhzIsBusier ? 'drawer.band-5' : 'drawer.band-24');

  return translator.t('graph.load-higher-value', {band, value});
}

/** One per-band load line, labeled with the band name. */
export function bandLoadLine(
  translator: Pick<Translator, 't'>,
  band: 'wifi24' | 'wifi5',
  result: BandLoadResult | undefined,
): string {
  const label = translator.t(band === 'wifi24' ? 'drawer.band-24' : 'drawer.band-5');

  return translator.t('graph.load-band-value', {band: label, value: loadValueText(translator, result)});
}
