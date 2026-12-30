import type {MndwEvent, Translator} from '@mndw/sdk';

const WIFI_BAND_KEYS: Readonly<Record<string, string>> = {
  '2.4GHz': 'summary.wifi.band_2_4',
  '5GHz': 'summary.wifi.band_5',
};

type PluginStopReason = Extract<MndwEvent, {topic: 'plugin.stopped'}>['payload']['reason'];

const PLUGIN_STOP_REASON_KEYS: Partial<Record<PluginStopReason, string>> = {
  disabled: 'summary.plugin.stop_reason.disabled',
  restarted: 'summary.plugin.stop_reason.restarted',
  updated: 'summary.plugin.stop_reason.updated',
  removed: 'summary.plugin.stop_reason.removed',
  shutdown: 'summary.plugin.stop_reason.shutdown',
};

function formatShortDuration(seconds: number, translator: Translator): string {
  const visibleSeconds = seconds < 60 ? Math.floor(seconds) : Math.floor(seconds / 60) * 60;
  const duration = translator.formatDuration(visibleSeconds, {style: 'short'});

  if (!translator.locale.startsWith('en')) {
    return duration;
  }

  return duration
    .replace(/(\d+)h/g, '$1 h')
    .replace(/(\d+)m/g, '$1 min')
    .replace(/(\d+)s/g, '$1 s');
}

function summarizeWifiClient(
  key: string,
  payload: {mac: string; band?: string | undefined; node?: string | undefined; node_name?: string | undefined},
  translator: Translator,
): string {
  const nodeName = payload.node === undefined ? undefined : payload.node_name ?? payload.node;

  if (payload.band === undefined) {
    if (nodeName !== undefined) {
      return translator.t(`${key}_node_no_band`, {mac: payload.mac, name: nodeName});
    }

    return translator.t(`${key}_no_band`, {mac: payload.mac});
  }

  const bandKey = WIFI_BAND_KEYS[payload.band];
  const band = bandKey === undefined ? payload.band : translator.t(bandKey);

  if (nodeName !== undefined) {
    return translator.t(`${key}_node`, {band, mac: payload.mac, name: nodeName});
  }

  return translator.t(key, {band, mac: payload.mac});
}

/**
 * A Wi-Fi link names its band; any other link, or none (a source that does not know it), gets a text that says nothing
 * about how the extender is attached.
 */
function summarizeMwsExtender(
  state: 'connected' | 'disconnected',
  payload: {
    mac: string;
    name?: string | undefined;
    link?: string | undefined;
    band?: string | undefined;
    down_ms?: number | undefined;
    rebooted?: boolean | undefined;
    reason?: string | undefined;
  },
  translator: Translator,
): string {
  const name = payload.name ?? payload.mac;

  if (state === 'connected' && payload.rebooted === true) {
    return translator.t('summary.mws.extender_restarted', {name});
  }

  if (state === 'connected' && payload.down_ms !== undefined) {
    return translator.t(
      'summary.mws.extender_connected_away',
      {length: formatShortDuration(payload.down_ms / 1000, translator), name},
    );
  }

  if (state === 'disconnected' && payload.reason === 'restart') {
    return translator.t('summary.mws.extender_disconnected_restart', {name});
  }

  if (state === 'disconnected' || payload.link !== 'wifi') {
    return translator.t(`summary.mws.extender_${state}`, {name});
  }

  const key = 'summary.mws.extender_connected_wifi';

  if (payload.band === undefined) {
    return translator.t(`${key}_no_band`, {name});
  }

  const bandKey = WIFI_BAND_KEYS[payload.band];
  const band = bandKey === undefined ? payload.band : translator.t(bandKey);

  return translator.t(key, {band, name});
}

function displayNodeName(node: string | undefined, name: string | undefined): string | undefined {
  return node === undefined ? undefined : name ?? node;
}

function summarizeWifiMove(event: Extract<MndwEvent, {topic: 'wifi.client_move'}>, translator: Translator): string {
  const {payload} = event;
  const from = displayNodeName(payload.from_node, payload.from_node_name);
  const to = displayNodeName(payload.node, payload.node_name);
  const bandKey = payload.band === undefined ? undefined : WIFI_BAND_KEYS[payload.band];
  const band = payload.band === undefined
    ? undefined
    : bandKey === undefined
    ? payload.band
    : translator.t(bandKey);

  if (payload.node === payload.from_node) {
    if (band === undefined) {
      return translator.t(
        to === undefined
          ? 'summary.wifi.client_switched_band_no_band'
          : 'summary.wifi.client_switched_band_node_no_band',
        to === undefined ? {mac: payload.mac} : {mac: payload.mac, name: to},
      );
    }

    return translator.t(
      to === undefined ? 'summary.wifi.client_switched_band' : 'summary.wifi.client_switched_band_node',
      to === undefined ? {band, mac: payload.mac} : {band, mac: payload.mac, name: to},
    );
  }

  const place = from === undefined
    ? 'from_device'
    : to === undefined
    ? 'to_device'
    : 'between_nodes';
  const values = {
    from: from ?? '',
    to: to ?? '',
    mac: payload.mac,
    band: band ?? '',
  };

  return translator.t(`summary.wifi.client_move_${place}${band === undefined ? '_no_band' : ''}`, values);
}

function summarizePort(
  state: 'up' | 'down',
  payload: {port: string; node?: string | undefined; node_name?: string | undefined},
  translator: Translator,
): string {
  const key = `summary.port.link_${state}`;

  if (payload.node === undefined) {
    return translator.t(`${key}_device`, {port: payload.port});
  }

  const name = payload.node_name ?? payload.node;

  return translator.t(`${key}_node`, {name, port: payload.port});
}

/**
 * Builds the one-line, translated description shown in a row summary.
 *
 * The default branch keeps a row readable when a newer daemon emits a topic this build does not know.
 */
export function summarizeEvent(event: MndwEvent, translator: Translator): string {
  switch (event.topic) {
    case 'wan.connected':
      return translator.t(
        'summary.wan.connected',
        {
          address: event.payload.address,
          interface: event.payload.label ?? event.payload.interface,
        },
      );
    case 'wan.disconnected':
      return event.payload.label !== undefined || event.payload.interface !== undefined
        ? translator.t('summary.wan.disconnected', {interface: event.payload.label ?? event.payload.interface})
        : translator.t('summary.wan.disconnected_no_interface');
    case 'wan.internet_lost':
      return translator.t('summary.wan.internet_lost');
    case 'wan.internet_restored':
      return event.payload.down_ms === undefined
        ? translator.t('summary.wan.internet_restored')
        : translator.t(
          'summary.wan.internet_restored_after',
          {length: formatShortDuration(event.payload.down_ms / 1000, translator)},
        );
    case 'net.ip_changed':
      return translator.t(
        'summary.net.ip_changed',
        {
          address: event.payload.address,
          interface: event.payload.interface,
          mask: event.payload.mask,
        },
      );
    case 'net.dhcp_lease':
      return translator.t(
        event.payload.action === 'remove' ? 'summary.net.dhcp_lease_remove' : 'summary.net.dhcp_lease_add',
        {name: event.payload.hostname || event.payload.mac, ip: event.payload.ip},
      );
    case 'net.client_new':
      return event.payload.ip === undefined
        ? translator.t('summary.net.client_new_no_ip', {name: event.payload.name ?? event.payload.mac})
        : translator.t('summary.net.client_new', {name: event.payload.name ?? event.payload.mac, ip: event.payload.ip});
    case 'wifi.client_join':
      return summarizeWifiClient('summary.wifi.client_join', event.payload, translator);
    case 'wifi.client_leave':
      return summarizeWifiClient('summary.wifi.client_leave', event.payload, translator);
    case 'wifi.client_move':
      return summarizeWifiMove(event, translator);
    case 'mws.extender_connected':
      return summarizeMwsExtender('connected', event.payload, translator);
    case 'mws.extender_disconnected':
      return summarizeMwsExtender('disconnected', event.payload, translator);
    case 'mws.session_up':
      return translator.t('summary.mws.session_up', {name: event.payload.name ?? event.payload.mac});
    case 'mws.session_down':
      return translator.t(
        event.payload.reason === 'restart' ? 'summary.mws.session_down_restart' : 'summary.mws.session_down',
        {name: event.payload.name ?? event.payload.mac},
      );
    case 'mws.extender_added':
      return translator.t('summary.mws.extender_added', {name: event.payload.name ?? event.payload.mac});
    case 'mws.extender_removed':
      return translator.t('summary.mws.extender_removed', {name: event.payload.name ?? event.payload.mac});
    case 'port.link_up':
      return summarizePort('up', event.payload, translator);
    case 'port.link_down':
      return summarizePort('down', event.payload, translator);
    case 'firewall.rebuilt':
      return translator.t(
        'summary.firewall.rebuilt',
        {
          table: event.payload.table,
          table_type: event.payload.table_type,
        },
      );
    case 'usb.attached':
      if (event.payload.model !== undefined && event.payload.vendor !== undefined) {
        return translator.t('summary.usb.attached', {model: event.payload.model, vendor: event.payload.vendor});
      }

      return translator.t('summary.usb.attached_device', {device: event.payload.device});
    case 'usb.detached':
      return translator.t(
        'summary.usb.detached',
        {
          device: event.payload.device,
          port: event.payload.port,
        },
      );
    case 'fs.mounted':
      return event.payload.label === undefined
        ? translator.t('summary.fs.mounted_no_label', {directory: event.payload.directory})
        : translator.t('summary.fs.mounted', {directory: event.payload.directory, label: event.payload.label});
    case 'fs.unmounted':
      return event.payload.label === undefined
        ? translator.t('summary.fs.unmounted_no_label', {directory: event.payload.directory})
        : translator.t('summary.fs.unmounted', {directory: event.payload.directory, label: event.payload.label});
    case 'clock.synced': {
      const offset = event.payload.offset_ms;

      return offset === undefined
        ? translator.t('summary.clock.synced')
        : translator.t('summary.clock.synced_offset', {offset: translator.formatNumber(offset)});
    }
    case 'schedule.fired':
      return translator.t(
        'summary.schedule.fired',
        {
          action: event.payload.action,
          name: event.payload.name,
        },
      );
    case 'button.pressed':
      return translator.t(
        'summary.button.pressed',
        {
          button: event.payload.button,
          gesture: event.payload.gesture,
        },
      );
    case 'auth.login':
      return translator.t(
        event.payload.success ? 'summary.auth.login' : 'summary.auth.login_failed',
        {
          ip: event.payload.ip,
          user: event.payload.user,
        },
      );
    case 'plugin.installed':
      if (event.payload.previous_version !== undefined) {
        return translator.t(
          'summary.plugin.updated',
          {
            name: event.payload.label ?? event.payload.name,
            previous_version: event.payload.previous_version,
            version: event.payload.version,
          },
        );
      }

      return translator.t(
        'summary.plugin.installed',
        {
          name: event.payload.label ?? event.payload.name,
          version: event.payload.version,
        },
      );
    case 'plugin.removed':
      return translator.t('summary.plugin.removed', {name: event.payload.label ?? event.payload.name});
    case 'plugin.approved':
      return translator.t(
        'summary.plugin.approved',
        {
          name: event.payload.label ?? event.payload.name,
          version: event.payload.version,
        },
      );
    case 'plugin.started':
      return translator.t('summary.plugin.started', {name: event.payload.label ?? event.payload.name});
    case 'plugin.stopped': {
      if (event.payload.reason === 'failed') {
        return translator.t(
          'summary.plugin.failed',
          {error: event.payload.error, name: event.payload.label ?? event.payload.name},
        );
      }

      const reasonKey = PLUGIN_STOP_REASON_KEYS[event.payload.reason];

      if (reasonKey === undefined) {
        return translator.t('summary.plugin.stopped_without_reason', {name: event.payload.label ?? event.payload.name});
      }

      return translator.t(
        'summary.plugin.stopped',
        {
          name: event.payload.label ?? event.payload.name,
          reason: translator.t(reasonKey),
        },
      );
    }
    case 'plugin.notice':
      return `${event.payload.label}: ${event.payload.texts?.[translator.locale] ?? event.payload.text}`;
    case 'daemon.started':
      if (event.payload.device_rebooted === true) {
        return translator.t('summary.daemon.device_rebooted', {version: event.payload.version});
      }

      return translator.t('summary.daemon.started', {version: event.payload.version});
    case 'daemon.stopping':
      return translator.t('summary.daemon.stopping', {reason: event.payload.reason});
    case 'daemon.updated':
      return translator.t('summary.daemon.updated', {version: event.payload.version});
    case 'storage.low':
      return translator.t(
        'summary.storage.low',
        {
          available: translator.formatBytes(event.payload.available_bytes),
          path: event.payload.path,
          threshold: translator.formatBytes(event.payload.threshold_bytes),
        },
      );
    case 'storage.ok':
      return translator.t(
        'summary.storage.ok',
        {
          available: translator.formatBytes(event.payload.available_bytes),
          path: event.payload.path,
        },
      );
    case 'telemetry.gathering_changed':
      return translator.t(event.payload.enabled ? 'summary.telemetry.enabled' : 'summary.telemetry.disabled');
    default:
      return String((event as {topic?: string}).topic ?? '');
  }
}
