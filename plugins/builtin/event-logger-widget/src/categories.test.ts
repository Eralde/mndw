import {describe, expect, it} from 'vitest';
import type {MndwEvent} from '@mndw/sdk';
import {EVENT_CATEGORIES, categoryForEvent, categoryForTopic, isEventCategory, matchesCategory} from './categories.js';

const EXPECTED_CATEGORIES = {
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
  'usb.attached': 'storage',
  'usb.detached': 'storage',
  'fs.mounted': 'storage',
  'fs.unmounted': 'storage',
  'storage.low': 'storage',
  'storage.ok': 'storage',
  'clock.synced': 'router',
  'schedule.fired': 'router',
  'button.pressed': 'router',
  'auth.login': 'router',
  'firewall.rebuilt': 'router',
  'plugin.installed': 'mndw',
  'plugin.removed': 'mndw',
  'plugin.approved': 'mndw',
  'plugin.notice': 'mndw',
  'plugin.started': 'mndw',
  'plugin.stopped': 'mndw',
  'daemon.started': 'mndw',
  'daemon.stopping': 'mndw',
  'daemon.updated': 'mndw',
  'telemetry.gathering_changed': 'mndw',
} as const;

describe('event categories', () => {
  it('maps every schema topic to its category', () => {
    for (const [topic, category] of Object.entries(EXPECTED_CATEGORIES)) {
      expect(categoryForTopic(topic), topic).toBe(category);
    }
  });

  it('categorizes port events by whether they identify an extender', () => {
    const routerPort: MndwEvent = {
      id: '01J8ZQ6ZK3W4T5Y6V7W8X9ABCD',
      ts: 1,
      topic: 'port.link_up',
      source: 'log',
      payload: {iface: 'GigabitEthernet0/0', port: '1'},
    };
    const extenderPort: MndwEvent = {
      id: '01J8ZQ6ZK3W4T5Y6V7W8X9ABCE',
      ts: 1,
      topic: 'port.link_down',
      source: 'log',
      payload: {iface: 'GigabitEthernet0/0', port: '1', node: '21', node_name: 'Hall'},
    };

    expect(categoryForEvent(routerPort)).toBe('router');
    expect(categoryForEvent(extenderPort)).toBe('mws');
    expect(matchesCategory(routerPort, 'router')).toBe(true);
    expect(matchesCategory(routerPort, 'mws')).toBe(false);
    expect(matchesCategory(extenderPort, 'mws')).toBe(true);
    expect(matchesCategory(extenderPort, 'router')).toBe(false);
  });

  it('matches only the chosen category, and always matches under All', () => {
    expect(matchesCategory('wan.connected', 'internet')).toBe(true);
    expect(matchesCategory('wan.connected', 'wifi')).toBe(false);
    expect(matchesCategory('wan.connected', 'all')).toBe(true);
    expect(matchesCategory('mws.extender_connected', 'mws')).toBe(true);
    expect(matchesCategory('mws.extender_connected', 'wifi')).toBe(false);
  });

  it('shows unknown topics only under All', () => {
    expect(categoryForTopic('future.topic')).toBeNull();

    for (const category of EVENT_CATEGORIES) {
      expect(matchesCategory('future.topic', category), category).toBe(category === 'all');
    }
  });

  it('rejects stored values that are not categories', () => {
    expect(isEventCategory('wifi')).toBe(true);
    expect(isEventCategory('All')).toBe(false);
    expect(isEventCategory('future')).toBe(false);
    expect(isEventCategory(null)).toBe(false);
  });
});
