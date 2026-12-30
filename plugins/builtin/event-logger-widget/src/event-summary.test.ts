import {describe, expect, it} from 'vitest';
import type {MndwEvent} from '@mndw/sdk';
import {createTestI18n} from '@mndw/sdk/testing';
import enMessages from '../i18n/en.json';
import ruMessages from '../i18n/ru.json';
import {summarizeEvent} from './event-summary.js';

const BASE = {id: '01J8ZQ6ZK3W4T5Y6V7W8X9ABCD', ts: 1} as const;

const CASES: ReadonlyArray<{event: MndwEvent; en: string; ru?: string}> = [
  {
    event: {
      ...BASE,
      topic: 'wan.connected',
      source: 'hook',
      payload: {interface: 'ppp0', address: '203.0.113.7', mask: '255.255.255.255', gateway: '203.0.113.1'},
    },
    en: 'Internet connection is up: ppp0, address 203.0.113.7',
  },
  {
    event: {...BASE, topic: 'wan.disconnected', source: 'hook', payload: {interface: 'ppp0'}},
    en: 'Internet connection is down: ppp0',
  },
  {
    event: {...BASE, topic: 'wan.disconnected', source: 'hook', payload: {}},
    en: 'Internet connection is down',
    ru: 'Подключение к интернету пропало',
  },
  {
    event: {...BASE, topic: 'wan.internet_lost', source: 'log', payload: {status: '0x0000'}},
    en: 'Internet access lost',
    ru: 'Доступ к интернету пропал',
  },
  {
    event: {...BASE, topic: 'wan.internet_restored', source: 'log', payload: {}},
    en: 'Internet access is back',
    ru: 'Доступ к интернету снова есть',
  },
  {
    event: {...BASE, topic: 'wan.internet_restored', source: 'log', payload: {down_ms: 120_000}},
    en: 'Internet access is back after 2 min',
    ru: 'Доступ к интернету снова есть, его не было 2 мин',
  },
  {
    event: {
      ...BASE,
      topic: 'wan.connected',
      source: 'hook',
      payload: {interface: 'ppp0', label: 'Fiber', address: '203.0.113.7', mask: '255.255.255.255',
        gateway: '203.0.113.1'},
    },
    en: 'Internet connection is up: Fiber, address 203.0.113.7',
  },
  {
    event: {
      ...BASE,
      topic: 'net.ip_changed',
      source: 'hook',
      payload: {
        interface: 'WifiMaster0/WifiStation0',
        systemName: 'apcli0',
        address: '192.168.1.10',
        mask: '255.255.255.0',
        link: 'up',
        connected: true,
      },
    },
    en: 'IP address changed: 192.168.1.10/255.255.255.0 on WifiMaster0/WifiStation0',
  },
  {
    event: {
      ...BASE,
      topic: 'net.dhcp_lease',
      source: 'log',
      payload: {mac: 'AA:BB', ip: '192.168.1.50', hostname: 'laptop', action: 'add'},
    },
    en: 'Client got an address: laptop, 192.168.1.50',
    ru: 'Клиент получил адрес: laptop, 192.168.1.50',
  },
  {
    event: {...BASE, topic: 'net.dhcp_lease', source: 'log',
      payload: {mac: 'AA:BC', ip: '192.168.1.51', action: 'add'}},
    en: 'Client got an address: AA:BC, 192.168.1.51',
    ru: 'Клиент получил адрес: AA:BC, 192.168.1.51',
  },
  {
    event: {...BASE, topic: 'net.dhcp_lease', source: 'log',
      payload: {mac: 'AA:BD', ip: '192.168.1.52', hostname: '', action: 'add'}},
    en: 'Client got an address: AA:BD, 192.168.1.52',
  },
  {
    event: {...BASE, topic: 'net.client_new', source: 'internal',
      payload: {mac: 'a8:bb:cc:dd:ee:ff', random_mac: false, name: 'phone', ip: '192.168.1.60'}},
    en: 'New client: phone, 192.168.1.60',
    ru: 'Новый клиент: phone, 192.168.1.60',
  },
  {
    event: {...BASE, topic: 'net.client_new', source: 'internal',
      payload: {mac: 'a8:bb:cc:dd:ee:01', random_mac: false}},
    en: 'New client: a8:bb:cc:dd:ee:01',
    ru: 'Новый клиент: a8:bb:cc:dd:ee:01',
  },
  {
    event: {...BASE, topic: 'net.dhcp_lease', source: 'log',
      payload: {mac: 'AA:BE', ip: '192.168.1.53', hostname: 'tablet', action: 'remove'}},
    en: 'Client released its address: tablet, 192.168.1.53',
    ru: 'Клиент вернул адрес: tablet, 192.168.1.53',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_join',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', iface: 'WifiMaster1/AccessPoint0', band: '5GHz'},
    },
    en: 'Wi-Fi client joined: aa:bb:cc:dd:ee:ff (5 GHz)',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_leave',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', iface: 'WifiMaster1/AccessPoint0', band: '5GHz'},
    },
    en: 'Wi-Fi client left: aa:bb:cc:dd:ee:ff (5 GHz)',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_join',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', iface: 'WifiMaster2/AccessPoint0'},
    },
    en: 'Wi-Fi client joined: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_leave',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', iface: 'WifiMaster2/AccessPoint0'},
    },
    en: 'Wi-Fi client left: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_join',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall', band: '5GHz'},
    },
    en: 'Wi-Fi client joined Hall: aa:bb:cc:dd:ee:ff (5 GHz)',
    ru: 'Wi-Fi клиент подключён к Hall: aa:bb:cc:dd:ee:ff (5 ГГц)',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_join',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall'},
    },
    en: 'Wi-Fi client joined Hall: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент подключён к Hall: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_leave',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall', band: '5GHz'},
    },
    en: 'Wi-Fi client left Hall: aa:bb:cc:dd:ee:ff (5 GHz)',
    ru: 'Wi-Fi клиент отключён от Hall: aa:bb:cc:dd:ee:ff (5 ГГц)',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_leave',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall'},
    },
    en: 'Wi-Fi client left Hall: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент отключён от Hall: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {
        mac: 'aa:bb:cc:dd:ee:ff',
        node: '21',
        node_name: 'Hall',
        from_node: '9',
        from_node_name: 'Office',
        band: '5GHz',
      },
    },
    en: 'Wi-Fi client moved from Office to Hall: aa:bb:cc:dd:ee:ff (5 GHz)',
    ru: 'Wi-Fi клиент перешёл с Office на Hall: aa:bb:cc:dd:ee:ff (5 ГГц)',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall', from_node: '9', from_node_name: 'Office'},
    },
    en: 'Wi-Fi client moved from Office to Hall: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент перешёл с Office на Hall: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall', band: '5GHz'},
    },
    en: 'Wi-Fi client moved from this device to Hall: aa:bb:cc:dd:ee:ff (5 GHz)',
    ru: 'Wi-Fi клиент перешёл с этого устройства на Hall: aa:bb:cc:dd:ee:ff (5 ГГц)',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall'},
    },
    en: 'Wi-Fi client moved from this device to Hall: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент перешёл с этого устройства на Hall: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', from_node: '9', from_node_name: 'Office', band: '2.4GHz'},
    },
    en: 'Wi-Fi client moved from Office to this device: aa:bb:cc:dd:ee:ff (2.4 GHz)',
    ru: 'Wi-Fi клиент перешёл с Office на это устройство: aa:bb:cc:dd:ee:ff (2,4 ГГц)',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', from_node: '9', from_node_name: 'Office'},
    },
    en: 'Wi-Fi client moved from Office to this device: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент перешёл с Office на это устройство: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall', from_node: '21', from_band: '2.4GHz',
        band: '5GHz'},
    },
    en: 'Wi-Fi client switched to 5 GHz on Hall: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент перешёл на 5 ГГц на узле Hall: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', from_band: '2.4GHz', band: '5GHz'},
    },
    en: 'Wi-Fi client switched to 5 GHz: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент перешёл на 5 ГГц: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', from_band: '5GHz'},
    },
    en: 'Wi-Fi client switched band: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент сменил диапазон: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'wifi.client_move',
      source: 'log',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', node: '21', node_name: 'Hall', from_node: '21', from_band: '5GHz'},
    },
    en: 'Wi-Fi client switched band on Hall: aa:bb:cc:dd:ee:ff',
    ru: 'Wi-Fi клиент сменил диапазон на узле Hall: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', link: 'wifi', iface: 'WifiMaster1/Backhaul0', band: '5GHz'},
    },
    en: 'Extender joined over Wi-Fi: Hall (5 GHz)',
    ru: 'Ретранслятор подключился по Wi-Fi: Hall (5 ГГц)',
  },
  {
    event: {
      ...BASE,
      topic: 'mws.extender_disconnected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', link: 'wifi', iface: 'WifiMaster1/Backhaul0', band: '5GHz'},
    },
    en: 'Extender disconnected: Hall',
    ru: 'Ретранслятор отключён: Hall',
  },
  {
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', link: 'wifi', iface: 'WifiMaster2/Backhaul0'},
    },
    en: 'Extender joined over Wi-Fi: Hall',
    ru: 'Ретранслятор подключился по Wi-Fi: Hall',
  },
  {
    event: {
      ...BASE,
      topic: 'mws.extender_disconnected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', link: 'wifi', iface: 'WifiMaster2/Backhaul0'},
    },
    en: 'Extender disconnected: Hall',
    ru: 'Ретранслятор отключён: Hall',
  },
  {
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', link: 'wired', name: 'Living room'},
    },
    en: 'Extender connected: Living room',
    ru: 'Ретранслятор подключён: Living room',
  },
  {
    event: {...BASE, topic: 'mws.extender_disconnected', source: 'internal', payload: {mac: 'aa:bb:cc:dd:ee:ff'}},
    en: 'Extender disconnected: aa:bb:cc:dd:ee:ff',
    ru: 'Ретранслятор отключён: aa:bb:cc:dd:ee:ff',
  },
  {
    event: {...BASE, topic: 'mws.extender_added', source: 'internal', payload: {cid: '21', mac: 'aa:bb', name: 'Hall'}},
    en: 'Extender added to the system: Hall',
    ru: 'Ретранслятор добавлен в систему: Hall',
  },
  {
    event: {...BASE, topic: 'mws.extender_removed', source: 'internal',
      payload: {cid: '21', mac: 'aa:bb', name: 'Hall'}},
    en: 'Extender removed from the system: Hall',
    ru: 'Ретранслятор удалён из системы: Hall',
  },
  {
    event: {...BASE, topic: 'mws.session_down', source: 'internal',
      payload: {cid: '21', mac: 'aa:bb', name: 'Hall', reason: 'auth'}},
    en: 'Remote control lost: Hall',
    ru: 'Удалённое управление потеряно: Hall',
  },
  {
    event: {...BASE, topic: 'mws.session_down', source: 'internal',
      payload: {cid: '21', mac: 'aa:bb', name: 'Hall', reason: 'restart'}},
    en: 'Remote control paused, extender is restarting: Hall',
    ru: 'Удалённое управление приостановлено, ретранслятор перезагружается: Hall',
  },
  {
    event: {...BASE, topic: 'mws.session_up', source: 'internal', payload: {cid: '21', mac: 'aa:bb', name: 'Hall'}},
    en: 'Remote control restored: Hall',
    ru: 'Удалённое управление восстановлено: Hall',
  },
  {
    event: {...BASE, topic: 'port.link_up', source: 'log', payload: {iface: 'GigabitEthernet0/0', port: '1'}},
    en: 'Port 1: link up',
    ru: 'Порт 1: соединение установлено',
  },
  {
    event: {...BASE, topic: 'port.link_down', source: 'log', payload: {iface: 'GigabitEthernet0/0', port: '1'}},
    en: 'Port 1: link down',
    ru: 'Порт 1: соединение потеряно',
  },
  {
    event: {...BASE, topic: 'port.link_up', source: 'log', payload: {iface: 'SFP0', port: 'SFP'}},
    en: 'Port SFP: link up',
    ru: 'Порт SFP: соединение установлено',
  },
  {
    event: {
      ...BASE,
      topic: 'port.link_up',
      source: 'log',
      payload: {iface: 'GigabitEthernet0/0', port: '2', node: '21', node_name: 'Hall'},
    },
    en: 'Hall, port 2: link up',
    ru: 'Hall, порт 2: соединение установлено',
  },
  {
    event: {
      ...BASE,
      topic: 'port.link_down',
      source: 'log',
      payload: {iface: 'GigabitEthernet0/0', port: '2', node: '21', node_name: 'Hall'},
    },
    en: 'Hall, port 2: link down',
    ru: 'Hall, порт 2: соединение потеряно',
  },
  {
    event: {...BASE, topic: 'firewall.rebuilt', source: 'hook', payload: {table_type: 'nat', table: 'prerouting'}},
    en: 'Firewall rebuilt: nat prerouting',
  },
  {
    event: {
      ...BASE,
      topic: 'usb.attached',
      source: 'hook',
      payload: {device: 'sda', model: 'USB Drive', vendor: 'Acme', port: '1-1'},
    },
    en: 'USB device attached: Acme USB Drive',
  },
  {
    event: {...BASE, topic: 'usb.attached', source: 'hook', payload: {device: 'sda', port: '1-1'}},
    en: 'USB device attached: sda',
  },
  {
    event: {...BASE, topic: 'usb.detached', source: 'hook', payload: {device: 'sda', port: '1-1'}},
    en: 'USB device detached: sda (port 1-1)',
  },
  {
    event: {
      ...BASE,
      topic: 'fs.mounted',
      source: 'hook',
      payload: {fs_type: 'ext4', label: 'data', directory: '/tmp/mnt/data'},
    },
    en: 'Filesystem mounted: data at /tmp/mnt/data',
  },
  {
    event: {
      ...BASE,
      topic: 'fs.unmounted',
      source: 'hook',
      payload: {label: 'data', directory: '/tmp/mnt/data'},
    },
    en: 'Filesystem unmounted: data at /tmp/mnt/data',
  },
  {
    event: {...BASE, topic: 'fs.mounted', source: 'hook', payload: {directory: '/opt'}},
    en: 'Filesystem mounted at /opt',
  },
  {
    event: {...BASE, topic: 'fs.unmounted', source: 'hook', payload: {directory: '/opt'}},
    en: 'Filesystem unmounted at /opt',
  },
  {
    event: {...BASE, topic: 'clock.synced', source: 'hook', payload: {}},
    en: 'Clock synchronized',
  },
  {
    event: {...BASE, topic: 'schedule.fired', source: 'hook', payload: {name: 'backup', action: 'start', elapsed: 0}},
    en: 'Schedule fired: backup (start)',
  },
  {
    event: {...BASE, topic: 'button.pressed', source: 'hook', payload: {button: 'wifi', gesture: 'click'}},
    en: 'Button pressed: wifi (click)',
  },
  {
    event: {
      ...BASE,
      topic: 'auth.login',
      source: 'log',
      payload: {user: 'admin', ip: '192.168.1.20', success: true},
    },
    en: 'Login succeeded: admin from 192.168.1.20',
  },
  {
    event: {...BASE, topic: 'plugin.installed', source: 'internal', payload: {name: 'sample-widget', version: '1.0.0'}},
    en: 'Plugin installed: sample-widget 1.0.0',
  },
  {
    event: {
      ...BASE,
      topic: 'plugin.installed',
      source: 'internal',
      payload: {name: 'sample-widget', version: '2.0.0', previous_version: '1.0.0'},
    },
    en: 'Plugin updated: sample-widget from 1.0.0 to 2.0.0',
    ru: 'Плагин обновлён: sample-widget, с 1.0.0 до 2.0.0',
  },
  {
    event: {
      ...BASE,
      topic: 'plugin.installed',
      source: 'internal',
      payload: {name: 'sample-widget', label: 'Sample widget', version: '2.0.0'},
    },
    en: 'Plugin installed: Sample widget 2.0.0',
  },
  {
    event: {...BASE, topic: 'plugin.removed', source: 'internal',
      payload: {name: 'sample-widget', label: 'Sample widget'}},
    en: 'Plugin removed: Sample widget',
  },
  {
    event: {...BASE, topic: 'plugin.approved', source: 'internal',
      payload: {name: 'sample-widget', label: 'Sample widget', version: '1.0.0'}},
    en: 'Plugin approved: Sample widget 1.0.0',
  },
  {
    event: {...BASE, topic: 'plugin.started', source: 'internal',
      payload: {name: 'sample-widget', label: 'Sample widget'}},
    en: 'Plugin started: Sample widget',
  },
  {
    event: {
      ...BASE,
      topic: 'plugin.notice',
      source: 'internal',
      payload: {plugin: 'backup', label: 'Backup', key: 'state', level: 'info', text: 'Ready'},
    },
    en: 'Backup: Ready',
  },
  {
    event: {
      ...BASE,
      topic: 'plugin.stopped',
      source: 'internal',
      payload: {name: 'sample-widget', label: 'Sample widget', reason: 'failed', error: 'exit status 1'},
    },
    en: 'Plugin stopped after repeated failures: Sample widget (exit status 1)',
    ru: 'Плагин остановлен после повторных сбоев: Sample widget (exit status 1)',
  },
  {
    event: {...BASE, topic: 'daemon.started', source: 'internal', payload: {version: '1.2.3'}},
    en: 'mndw started: 1.2.3',
  },
  {
    event: {...BASE, topic: 'daemon.started', source: 'internal', payload: {version: '1.2.3', device_rebooted: true}},
    en: 'Device restarted, mndw started: 1.2.3',
    ru: 'Устройство перезагрузилось, mndw запущена: 1.2.3',
  },
  {
    event: {...BASE, topic: 'daemon.stopping', source: 'internal', payload: {reason: 'shutdown'}},
    en: 'mndw is stopping',
  },
  {
    event: {...BASE, topic: 'daemon.updated', source: 'internal', payload: {version: '1.2.4'}},
    en: 'mndw was updated to 1.2.4',
  },
  {
    event: {
      ...BASE,
      topic: 'storage.low',
      source: 'internal',
      payload: {path: '/opt', available_bytes: 123456789, threshold_bytes: 268435456},
    },
    en: 'Low storage on /opt: 123 MB available (threshold 268 MB)',
  },
  {
    event: {...BASE, topic: 'storage.ok', source: 'internal', payload: {path: '/opt', available_bytes: 123456789}},
    en: 'There is enough space on /opt again: 123 MB free',
    ru: 'На /opt снова достаточно места: свободно 123 МБ',
  },
  {
    event: {...BASE, topic: 'telemetry.gathering_changed', source: 'internal', payload: {enabled: true}},
    en: 'Telemetry gathering enabled',
  },
];

const PLUGIN_STOP_CASES = [
  {
    reason: 'disabled',
    en: 'Plugin stopped: Backup (turned off)',
    ru: 'Плагин остановлен: Backup (выключен)',
  },
  {
    reason: 'restarted',
    en: 'Plugin stopped: Backup (restart)',
    ru: 'Плагин остановлен: Backup (перезапуск)',
  },
  {
    reason: 'updated',
    en: 'Plugin stopped: Backup (update)',
    ru: 'Плагин остановлен: Backup (обновление)',
  },
  {
    reason: 'removed',
    en: 'Plugin stopped: Backup (removal)',
    ru: 'Плагин остановлен: Backup (удаление)',
  },
  {
    reason: 'shutdown',
    en: 'Plugin stopped: Backup (mndw is stopping)',
    ru: 'Плагин остановлен: Backup (mndw останавливается)',
  },
  {
    reason: 'reconciled',
    en: 'Plugin stopped: Backup',
    ru: 'Плагин остановлен: Backup',
  },
  {
    reason: 'future-reason',
    en: 'Plugin stopped: Backup',
    ru: 'Плагин остановлен: Backup',
  },
] as const;

const FACT_SUMMARY_CASES: ReadonlyArray<{name: string; event: MndwEvent; en: string; ru: string}> = [
  {
    name: 'seconds below a minute',
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', down_ms: 40_000},
    },
    en: 'Extender connected: Hall, it was away for 40 s',
    ru: 'Ретранслятор подключён: Hall, его не было 40 с',
  },
  {
    name: 'seconds are dropped at one minute',
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', down_ms: 100_000},
    },
    en: 'Extender connected: Hall, it was away for 1 min',
    ru: 'Ретранслятор подключён: Hall, его не было 1 мин',
  },
  {
    name: 'whole hours and minutes drop seconds',
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', down_ms: 3_900_000},
    },
    en: 'Extender connected: Hall, it was away for 1 h 5 min',
    ru: 'Ретранслятор подключён: Hall, его не было 1 ч 5 мин',
  },
  {
    name: 'away duration',
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', link: 'wifi', band: '5GHz', down_ms: 180_000},
    },
    en: 'Extender connected: Hall, it was away for 3 min',
    ru: 'Ретранслятор подключён: Hall, его не было 3 мин',
  },
  {
    name: 'rebooted takes precedence over duration',
    event: {
      ...BASE,
      topic: 'mws.extender_connected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', link: 'wifi', band: '2.4GHz', down_ms: 180_000, rebooted: true},
    },
    en: 'Extender restarted: Hall',
    ru: 'Ретранслятор перезагрузился: Hall',
  },
  {
    name: 'restart disconnect',
    event: {
      ...BASE,
      topic: 'mws.extender_disconnected',
      source: 'internal',
      payload: {mac: 'aa:bb:cc:dd:ee:ff', name: 'Hall', link: 'wifi', band: '5GHz', reason: 'restart'},
    },
    en: 'Extender disconnected, it is restarting: Hall',
    ru: 'Ретранслятор отключён, он перезагружается: Hall',
  },
];

const enI18n = createTestI18n(enMessages);

describe('summarizeEvent', () => {
  it('summarizes every schema topic in English', () => {
    for (const testCase of CASES) {
      expect(summarizeEvent(testCase.event, enI18n), testCase.event.topic).toBe(testCase.en);
    }
  });

  it('has a translated summary for every topic in both catalogs', () => {
    for (const i18n of [enI18n, createTestI18n(ruMessages, 'ru')]) {
      for (const {event} of CASES) {
        const summary = summarizeEvent(event, i18n);

        expect(summary, event.topic).not.toBe(event.topic);
        expect(summary, event.topic).not.toMatch(/^summary\./);
        expect(summary, event.topic).not.toMatch(/\{[a-z_]+\}/);
      }
    }
  });

  it('uses the specified English and Russian wording for logger rows', () => {
    const ruI18n = createTestI18n(ruMessages, 'ru');

    for (const {event, en, ru} of CASES) {
      if (ru !== undefined) {
        expect(summarizeEvent(event, enI18n), `${event.topic} English`).toBe(en);
        expect(summarizeEvent(event, ruI18n), `${event.topic} Russian`).toBe(ru);
      }
    }
  });

  it.each(PLUGIN_STOP_CASES)('uses accepted plugin stop wording for $reason', ({reason, en, ru}) => {
    const event = {
      ...BASE,
      topic: 'plugin.stopped',
      source: 'internal',
      payload: {name: 'Backup', reason},
    } as unknown as MndwEvent;
    const ruI18n = createTestI18n(ruMessages, 'ru');

    expect(summarizeEvent(event, enI18n)).toBe(en);
    expect(summarizeEvent(event, ruI18n)).toBe(ru);
  });

  it('uses plugin notice text for page locale, falls back to text, and keeps it as one literal line', () => {
    const event: MndwEvent = {
      ...BASE,
      topic: 'plugin.notice',
      source: 'internal',
      payload: {
        plugin: 'backup',
        label: 'Backup',
        key: 'state',
        level: 'info',
        text: '<i>fallback</i>',
        texts: {en: '<b>English</b>', ru: 'Текст по-русски'},
      },
    };
    const ruI18n = createTestI18n(ruMessages, 'ru');
    const frI18n = createTestI18n(enMessages, 'fr');
    const summaries = [
      summarizeEvent(event, enI18n),
      summarizeEvent(event, ruI18n),
      summarizeEvent(event, frI18n),
    ];

    expect(summaries).toEqual([
      'Backup: <b>English</b>',
      'Backup: Текст по-русски',
      'Backup: <i>fallback</i>',
    ]);

    for (const summary of summaries) {
      expect(summary).not.toMatch(/[\r\n]/);
    }
  });

  it.each(FACT_SUMMARY_CASES)('shows the accepted $name summary in English and Russian', ({event, en, ru}) => {
    const ruI18n = createTestI18n(ruMessages, 'ru');

    expect(summarizeEvent(event, enI18n)).toBe(en);
    expect(summarizeEvent(event, ruI18n)).toBe(ru);
  });

  it('uses the login result and the optional clock offset', () => {
    const failedLogin: MndwEvent = {
      ...BASE,
      topic: 'auth.login',
      source: 'log',
      payload: {user: 'admin', ip: '192.168.1.20', success: false},
    };
    const synced: MndwEvent = {...BASE, topic: 'clock.synced', source: 'hook', payload: {offset_ms: 12}};
    const ruI18n = createTestI18n(ruMessages, 'ru');

    expect(summarizeEvent(failedLogin, enI18n)).toBe('Login failed: admin from 192.168.1.20');
    expect(summarizeEvent(failedLogin, ruI18n)).toBe('Ошибка входа: admin с 192.168.1.20');
    expect(summarizeEvent(synced, enI18n)).toBe('Clock synchronized (offset 12 ms)');
    expect(summarizeEvent(synced, ruI18n)).toBe('Часы синхронизированы (смещение 12 мс)');
  });

  it('shows the band in the host language and omits it when the payload has none', () => {
    const payload = {mac: 'aa:bb:cc:dd:ee:ff', iface: 'WifiMaster0/AccessPoint0'};
    const join24: MndwEvent = {...BASE, topic: 'wifi.client_join', source: 'log',
      payload: {...payload, band: '2.4GHz'}};
    const leave24: MndwEvent = {...BASE, topic: 'wifi.client_leave', source: 'log',
      payload: {...payload, band: '2.4GHz'}};
    const join5: MndwEvent = {...BASE, topic: 'wifi.client_join', source: 'log', payload: {...payload, band: '5GHz'}};
    const joinNoBand: MndwEvent = {...BASE, topic: 'wifi.client_join', source: 'log', payload};
    const leaveNoBand: MndwEvent = {...BASE, topic: 'wifi.client_leave', source: 'log', payload};
    const ruI18n = createTestI18n(ruMessages, 'ru');

    expect(summarizeEvent(join24, enI18n)).toBe('Wi-Fi client joined: aa:bb:cc:dd:ee:ff (2.4 GHz)');
    expect(summarizeEvent(leave24, enI18n)).toBe('Wi-Fi client left: aa:bb:cc:dd:ee:ff (2.4 GHz)');
    expect(summarizeEvent(join24, ruI18n)).toBe('Wi-Fi клиент подключён: aa:bb:cc:dd:ee:ff (2,4 ГГц)');
    expect(summarizeEvent(leave24, ruI18n)).toBe('Wi-Fi клиент отключён: aa:bb:cc:dd:ee:ff (2,4 ГГц)');
    expect(summarizeEvent(join5, ruI18n)).toBe('Wi-Fi клиент подключён: aa:bb:cc:dd:ee:ff (5 ГГц)');
    expect(summarizeEvent(joinNoBand, ruI18n)).toBe('Wi-Fi клиент подключён: aa:bb:cc:dd:ee:ff');
    expect(summarizeEvent(leaveNoBand, ruI18n)).toBe('Wi-Fi клиент отключён: aa:bb:cc:dd:ee:ff');
  });

  it('summarizes extender events in Russian by link, with and without a band', () => {
    const mac = 'aa:bb:cc:dd:ee:ff';
    const wifi = {mac, link: 'wifi', iface: 'WifiMaster0/Backhaul0'};
    const join: MndwEvent = {...BASE, topic: 'mws.extender_connected', source: 'internal',
      payload: {...wifi, band: '2.4GHz'}};
    const leave: MndwEvent = {...BASE, topic: 'mws.extender_disconnected', source: 'internal',
      payload: {...wifi, band: '5GHz'}};
    const joinNoBand: MndwEvent = {...BASE, topic: 'mws.extender_connected', source: 'internal', payload: wifi};
    const leaveNoBand: MndwEvent = {...BASE, topic: 'mws.extender_disconnected', source: 'internal', payload: wifi};
    const joinNoLink: MndwEvent = {...BASE, topic: 'mws.extender_connected', source: 'internal', payload: {mac}};
    const leaveWired: MndwEvent = {...BASE, topic: 'mws.extender_disconnected', source: 'internal',
      payload: {mac, link: 'wired'}};
    const ruI18n = createTestI18n(ruMessages, 'ru');

    expect(summarizeEvent(join, ruI18n)).toBe('Ретранслятор подключился по Wi-Fi: aa:bb:cc:dd:ee:ff (2,4 ГГц)');
    expect(summarizeEvent(leave, ruI18n)).toBe('Ретранслятор отключён: aa:bb:cc:dd:ee:ff');
    expect(summarizeEvent(join, enI18n)).toBe('Extender joined over Wi-Fi: aa:bb:cc:dd:ee:ff (2.4 GHz)');
    expect(summarizeEvent(leave, enI18n)).toBe('Extender disconnected: aa:bb:cc:dd:ee:ff');
    expect(summarizeEvent(joinNoBand, ruI18n)).toBe('Ретранслятор подключился по Wi-Fi: aa:bb:cc:dd:ee:ff');
    expect(summarizeEvent(leaveNoBand, ruI18n)).toBe('Ретранслятор отключён: aa:bb:cc:dd:ee:ff');
    expect(summarizeEvent(joinNoLink, ruI18n)).toBe('Ретранслятор подключён: aa:bb:cc:dd:ee:ff');
    expect(summarizeEvent(leaveWired, ruI18n)).toBe('Ретранслятор отключён: aa:bb:cc:dd:ee:ff');
  });

  it('formats low-storage sizes in decimal steps with localized units', () => {
    const lowStorage: MndwEvent = {
      ...BASE,
      topic: 'storage.low',
      source: 'internal',
      payload: {path: '/opt', available_bytes: 123456789, threshold_bytes: 268435456},
    };
    const tiny: MndwEvent = {
      ...BASE,
      topic: 'storage.low',
      source: 'internal',
      payload: {path: '/opt', available_bytes: 512, threshold_bytes: 1024},
    };
    const ruI18n = createTestI18n(ruMessages, 'ru');

    expect(summarizeEvent(lowStorage, enI18n)).toBe(
      'Low storage on /opt: 123 MB available (threshold 268 MB)',
    );
    expect(summarizeEvent(lowStorage, ruI18n)).toBe(
      'Мало места на /opt: доступно 123 МБ (порог 268 МБ)',
    );
    expect(summarizeEvent(tiny, enI18n)).toBe('Low storage on /opt: 512 B available (threshold 1 kB)');
    expect(summarizeEvent(tiny, ruI18n)).toBe('Мало места на /opt: доступно 512 Б (порог 1 кБ)');
  });

  it('falls back to the raw topic for an unknown event', () => {
    const unknown = {
      ...BASE,
      topic: 'future.topic',
      source: 'hook',
      payload: {},
    } as unknown as MndwEvent;

    expect(summarizeEvent(unknown, enI18n)).toBe('future.topic');
  });
});
