import type {EventTopic, MndwEvent} from '@mndw/sdk';

export const EVENT_CATEGORIES = ['all', 'internet', 'wifi', 'mws', 'storage', 'router', 'mndw'] as const;

export type EventCategory = (typeof EVENT_CATEGORIES)[number];

/**
 * Exhaustive by construction: adding a topic to the SDK schema fails type-checking until it is placed in a category.
 * An unknown runtime topic (a newer daemon) is intentionally missing from this map.
 */
const CATEGORY_BY_TOPIC: Readonly<Record<EventTopic, EventCategory>> = {
  'wan.connected': 'internet',
  'wan.disconnected': 'internet',
  'wan.internet_lost': 'internet',
  'wan.internet_restored': 'internet',
  'net.ip_changed': 'internet',
  'net.dhcp_lease': 'internet',
  'net.client_new': 'internet',
  'wifi.client_join': 'wifi',
  'wifi.client_leave': 'wifi',
  'wifi.client_move': 'wifi',
  'mws.extender_connected': 'mws',
  'mws.extender_disconnected': 'mws',
  'mws.session_up': 'mws',
  'mws.session_down': 'mws',
  'mws.extender_added': 'mws',
  'mws.extender_removed': 'mws',
  'port.link_up': 'router',
  'port.link_down': 'router',
  'firewall.rebuilt': 'router',
  'usb.attached': 'storage',
  'usb.detached': 'storage',
  'fs.mounted': 'storage',
  'fs.unmounted': 'storage',
  'clock.synced': 'router',
  'schedule.fired': 'router',
  'button.pressed': 'router',
  'auth.login': 'router',
  'plugin.installed': 'mndw',
  'plugin.removed': 'mndw',
  'plugin.approved': 'mndw',
  'plugin.notice': 'mndw',
  'plugin.started': 'mndw',
  'plugin.stopped': 'mndw',
  'daemon.started': 'mndw',
  'daemon.stopping': 'mndw',
  'daemon.updated': 'mndw',
  'storage.low': 'storage',
  'storage.ok': 'storage',
  'telemetry.gathering_changed': 'mndw',
};

export function isEventCategory(value: string | null | undefined): value is EventCategory {
  return typeof value === 'string' && (EVENT_CATEGORIES as readonly string[]).includes(value);
}

/** Returns null when this build does not know the topic; such rows appear only under All. */
export function categoryForTopic(topic: string): EventCategory | null {
  const categories = CATEGORY_BY_TOPIC as Readonly<Record<string, EventCategory | undefined>>;

  return categories[topic] ?? null;
}

export function categoryForEvent(event: MndwEvent): EventCategory | null {
  if (event.topic === 'port.link_up' || event.topic === 'port.link_down') {
    return event.payload.node === undefined ? 'router' : 'mws';
  }

  return categoryForTopic(event.topic);
}

export function matchesCategory(event: MndwEvent | string, category: EventCategory): boolean {
  return category === 'all'
    || (typeof event === 'string' ? categoryForTopic(event) : categoryForEvent(event)) === category;
}
