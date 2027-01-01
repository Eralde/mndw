import {type Column, column} from '@mndw/ui';
import {vueCell} from '@mndw/ui-vue';
import type {Translator} from '@mndw/sdk';
import type {ClientRecord} from '../services/clients.js';
import AddressCell from './AddressCell.vue';
import ClientNameCell from './ClientNameCell.vue';
import ConnectionCell from './ConnectionCell.vue';
import TitledTextCell from './TitledTextCell.vue';
import {
  type AddressView,
  type ClientNameView,
  type ConnectionView,
  DASH,
  type LinkStatusView,
  type TitledText,
  type WakeActionView,
} from './cell-views.js';
import {type NodeNames, rememberedIcon, rememberedText} from './remembered-link.js';
import {type RssiQuality, type RssiThresholds, rssiQuality} from './rssi.js';

function speedText(translator: Translator, mbps: number): string {
  return translator.formatNumber(mbps, {style: 'unit', unit: 'megabit-per-second', unitDisplay: 'short'});
}

function wiredSpeedText(translator: Translator, speed: number | null | undefined): string {
  return speed === null || speed === undefined || !Number.isFinite(speed) ? DASH : speedText(translator, speed);
}

function wiredPortText(translator: Translator, port: string | null | undefined): string {
  return port === null || port === undefined || port === '' || port === 'undefined'
    ? DASH
    : `${translator.t('port')} ${port}`;
}

function linkView(translator: Translator, row: ClientRecord): LinkStatusView {
  if (row.link === 'up') {
    return {tone: 'up', label: translator.t('link.online')};
  }

  if (row.link === 'down') {
    return {tone: 'down', label: translator.t('link.offline')};
  }

  return {tone: 'unavailable', label: translator.t('link.unavailable')};
}

export interface WakeHandlers {
  /** Answers for one MAC; reads reactive state, and is called from the cell, not while columns are built. */
  isSending: (mac: string) => boolean;
  onWake: (client: ClientRecord) => void;
}

export interface OpenHandlers {
  onOpen: (client: ClientRecord) => void;
}

function wakeView(translator: Translator, row: ClientRecord, wake: WakeHandlers): WakeActionView {
  return {
    label: translator.t('wake.label'),
    ariaLabel: translator.t('wake.aria', {name: row.displayName}),
    isSending: () => wake.isSending(row.mac),
    onWake: () => wake.onWake(row),
  };
}

function nameView(
  translator: Translator,
  row: ClientRecord,
  wake: WakeHandlers | undefined,
  open: OpenHandlers | undefined,
): ClientNameView {
  const view: ClientNameView = {displayName: row.displayName, link: linkView(translator, row)};

  if (wake !== undefined && !row.active) {
    view.wake = wakeView(translator, row, wake);
  }

  if (open !== undefined) {
    view.open = {
      ariaLabel: translator.t('client-dialog.open', {name: row.displayName}),
      onOpen: () => open.onOpen(row),
    };
  }

  return view;
}

/** An offline row's IP is the last one the device list remembers, so it is not shown as current. */
function addressView(row: ClientRecord): AddressView {
  return {primary: row.active ? row.ip ?? DASH : DASH, mac: row.mac};
}

const RSSI_LEVEL_KEYS: Record<Exclude<RssiQuality, 'unknown'>, string> = {
  good: 'rssi-level.good',
  fair: 'rssi-level.fair',
  weak: 'rssi-level.weak',
};

function rssiLevelTitle(translator: Translator, quality: RssiQuality): string | undefined {
  return quality === 'unknown' ? undefined : translator.t(RSSI_LEVEL_KEYS[quality]);
}

function rssiText(rssi: number | null): string {
  return rssi === null || !Number.isFinite(rssi) ? DASH : String(rssi);
}

function connectionView(
  translator: Translator,
  row: ClientRecord,
  thresholds: RssiThresholds,
  names: NodeNames,
): ConnectionView {
  const {connection, connectionType, remembered} = row;

  if (connectionType === 'unknown' || connection === null) {
    return remembered === null
      ? {kind: 'none'}
      : {kind: 'remembered', icon: rememberedIcon(remembered), text: rememberedText(translator, remembered, names)};
  }

  if ('accessPointId' in connection) {
    const quality = rssiQuality(connection.rssi, thresholds);

    return {
      kind: 'wireless',
      label: translator.t('rssi'),
      rssi: rssiText(connection.rssi),
      rate: speedText(translator, connection.txrate),
      quality,
      title: rssiLevelTitle(translator, quality),
    };
  }

  return {
    kind: 'wired',
    speed: wiredSpeedText(translator, connection.speed),
    port: wiredPortText(translator, connection.port),
  };
}

/** The cell keeps the two largest units to stay narrow; the title carries the full duration. */
function durationView(
  translator: Translator,
  seconds: number | null,
  format: (compact: string) => string = (compact) => compact,
): TitledText {
  return seconds === null
    ? {text: DASH, title: undefined}
    : {
      text: format(translator.formatDuration(seconds, {style: 'short', maxUnits: 2})),
      title: translator.formatDuration(seconds, {style: 'long'}),
    };
}

export function buildColumns(
  translator: Translator,
  thresholds: RssiThresholds,
  nodeNames: NodeNames,
  wake?: WakeHandlers,
  open?: OpenHandlers,
): Column<ClientRecord>[] {
  return [
    column<ClientRecord>()({
      id: 'name',
      label: translator.t('column.name'),
      accessor: (row) => nameView(translator, row, wake, open),
      sticky: 'start',
      width: '12rem',
      hideable: false,
      renderer: vueCell<ClientRecord, ClientNameView>()(ClientNameCell),
    }),
    column<ClientRecord>()({
      id: 'address',
      label: translator.t('column.address'),
      accessor: addressView,
      renderer: vueCell<ClientRecord, AddressView>()(AddressCell),
      hideable: true,
    }),
    column<ClientRecord>()({
      id: 'connection',
      label: translator.t('column.connection'),
      accessor: (row) => connectionView(translator, row, thresholds, nodeNames),
      renderer: vueCell<ClientRecord, ConnectionView>()(ConnectionCell),
      hideable: true,
    }),
    column<ClientRecord>()({
      id: 'uptime',
      label: translator.t('column.uptime'),
      accessor: (row) => durationView(translator, row.uptime),
      renderer: vueCell<ClientRecord, TitledText>()(TitledTextCell),
      nowrap: true,
      hideable: true,
    }),
    column<ClientRecord>()({
      id: 'lastSeen',
      label: translator.t('column.last-seen'),
      accessor: (row) => durationView(translator, row.lastSeen, (duration) => translator.t('elapsed.ago', {duration})),
      renderer: vueCell<ClientRecord, TitledText>()(TitledTextCell),
      nowrap: true,
      hideable: true,
    }),
  ];
}
