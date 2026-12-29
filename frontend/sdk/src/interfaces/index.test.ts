import {readFileSync} from 'node:fs';
import {
  CommonEntity,
  type InterfaceCollection,
  type ModelPlugin,
  PortEntity,
  SegmentEntity,
  VlanEntity,
  WireguardEntity,
  replaceEntityClass,
} from '@rci-tools/interfaces';
import {firstValueFrom, toArray} from 'rxjs';
import {afterEach, describe, expect, it} from 'vitest';
import type {DeviceInfo} from '../context.js';
import {type TestPluginContext, createTestInterfaceReplies, createTestPluginContext} from '../testing/index.js';
import {type PluginInterfaces, createInterfaces} from './index.js';

// A real `show version` of a router that has the wifi_ft feature and the wpa-eap component.
const showVersion = JSON.parse(
  readFileSync(new URL('./fixtures/show-version.json', import.meta.url), 'utf8'),
) as {
  device: string;
  vendor: string;
  manufacturer: string;
  model: string;
  series: string;
  region: string;
  hw_id: string;
  hw_version: string;
  title: string;
  release: string;
  ndw: {features: string; components: string};
};

const parseList = (raw: string): string[] => {
  return raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
};

// What the host does with `show version`: the lists as the device wrote them, lookups ignoring case.
const deviceInfoFrom = (version: typeof showVersion, without: readonly string[] = []): DeviceInfo => {
  const features = parseList(version.ndw.features).filter((name) => !without.includes(name));
  const components = parseList(version.ndw.components);

  return {
    deviceName: version.device,
    vendor: version.vendor,
    manufacturer: version.manufacturer,
    model: version.model,
    series: version.series,
    region: version.region,
    hwId: version.hw_id,
    hwVersion: version.hw_version,
    firmwareVersion: version.title,
    firmwareRelease: version.release,
    features,
    components,
    switchports: {list: [], layout: [], hasPortStats: false},
    usb: {ports: []},
    hasFeature: (name) => features.includes(name.toLowerCase()),
    hasComponent: (name) => components.includes(name.toLowerCase()),
  };
};

const REPLIES = {
  show: {
    'Bridge0': {id: 'Bridge0', address: '192.0.2.10'},
    'GigabitEthernet0/Vlan1': {id: 'GigabitEthernet0/Vlan1', type: 'Vlan'},
    'GigabitEthernet1/0': {id: 'GigabitEthernet1/0', label: '0', type: 'Port'},
  },
  sc: {
    'Bridge0': {iseg: {}},
    'GigabitEthernet0/Vlan1': {description: 'first'},
  },
};

const standbyAvailable = (collection: InterfaceCollection | null): boolean => {
  const vlan = collection?.get('GigabitEthernet0/Vlan1');

  if (!(vlan instanceof VlanEntity)) {
    throw new Error('Vlan1 is not a VlanEntity');
  }

  return vlan.isp.standby.isAvailable();
};

const segmentOf = (collection: InterfaceCollection | null): SegmentEntity => {
  const segment = collection?.get('Bridge0');

  if (!(segment instanceof SegmentEntity)) {
    throw new Error('Bridge0 is not a SegmentEntity');
  }

  return segment;
};

const WIREGUARD_REPLIES = {
  show: {...REPLIES.show, Wireguard1: {id: 'Wireguard1', type: 'Wireguard'}},
  sc: {...REPLIES.sc, Wireguard1: {description: 'tunnel'}},
};

class FirstWireguardEntity extends CommonEntity {}

class SecondWireguardEntity extends CommonEntity {}

class LabeledVlanEntity extends VlanEntity {}

const wireguardPlugin = (name: string, ctor: typeof CommonEntity): ModelPlugin => {
  return {
    name,
    entities: [{id: `${name}:wireguard`, priority: 50, match: (dto) => dto.show.type === 'Wireguard', ctor}],
  };
};

describe('createInterfaces', () => {
  let fixture: TestPluginContext | undefined;

  afterEach(() => {
    fixture?.unmount();

    fixture = undefined;
  });

  it('has no collection before the first read and a new one for each reply set', async () => {
    fixture = createTestPluginContext({device: {info: deviceInfoFrom(showVersion)}});

    const interfaces = createInterfaces(fixture.context);

    expect(interfaces.collection).toBeNull();

    fixture.interfaces.setReplies(createTestInterfaceReplies(REPLIES));

    const first = interfaces.collection;

    expect(first).not.toBeNull();
    expect(first?.get('GigabitEthernet1/0')).toBeInstanceOf(PortEntity);
    expect(interfaces.collection).toBe(first);
    expect(interfaces.source).toBe(fixture.context.device.interfaces);

    const emitted = firstValueFrom(interfaces.collection$.pipe(toArray()));

    fixture.interfaces.setReplies(
      createTestInterfaceReplies({...REPLIES, sc: {...REPLIES.sc, 'GigabitEthernet0/Vlan1': {description: 'second'}}}),
    );
    fixture.unmount();

    const [replayed, next] = await emitted;

    expect(replayed).toBe(first);
    expect(next).not.toBe(first);
    expect(next?.get('GigabitEthernet0/Vlan1')?.description.readConfig()).toBe('second');
    expect(first?.get('GigabitEthernet0/Vlan1')?.description.readConfig()).toBe('first');
  });

  it.each([
    {name: 'the feature and the component the device reports', mode: 'router', without: [], iapp: true, standby: true},
    {name: 'a device without the feature', mode: 'router', without: ['wifi_ft'], iapp: false, standby: true},
    {name: 'a device that is not in router mode', mode: 'ap', without: [], iapp: true, standby: false},
  ])('gives the model $name', ({mode, without, iapp, standby}) => {
    fixture = createTestPluginContext({
      device: {
        info: deviceInfoFrom(showVersion, without),
        interfaces: {replies: createTestInterfaceReplies({...REPLIES, mode})},
      },
    });

    const {collection} = createInterfaces(fixture.context);

    expect(segmentOf(collection).iappKey.isAvailable()).toBe(iapp);
    expect(segmentOf(collection).radiusSecret.isAvailable()).toBe(true);
    expect(standbyAvailable(collection)).toBe(standby);
  });

  it('fails with a reason on a host that has no device.interfaces', () => {
    fixture = createTestPluginContext();

    const device = {info: fixture.context.device.info, rci: fixture.context.device.rci};
    const context = Object.freeze({...fixture.context, device}) as typeof fixture.context;

    expect(() => createInterfaces(context)).toThrow('no device.interfaces');
  });
});

const WRONG_EXTENSIONS: Array<{name: string; plugin: ModelPlugin; message: string}> = [
  {
    name: 'a priority outside 1-99',
    plugin: {
      name: 'bad',
      entities: [{id: 'bad:type', priority: 100, match: () => false, ctor: FirstWireguardEntity}],
    },
    message: 'priority 100',
  },
  {
    name: 'an id a built-in rule has',
    plugin: {
      name: 'bad',
      entities: [{id: 'core:segment', priority: 50, match: () => false, ctor: FirstWireguardEntity}],
    },
    message: 'is reserved',
  },
  {
    name: 'a class replaced twice',
    plugin: {
      name: 'bad',
      replace: [
        replaceEntityClass(VlanEntity, LabeledVlanEntity),
        replaceEntityClass(VlanEntity, LabeledVlanEntity),
      ],
    },
    message: 'replaces VlanEntity twice',
  },
];

const collectionOf = (interfaces: PluginInterfaces): InterfaceCollection => {
  const {collection} = interfaces;

  if (collection === null) {
    throw new Error('no collection');
  }

  return collection;
};

const contextWith = (replies = createTestInterfaceReplies(WIREGUARD_REPLIES)): TestPluginContext => {
  return createTestPluginContext({
    device: {info: deviceInfoFrom(showVersion), interfaces: {replies}},
  });
};

describe('createInterfaces plugins option', () => {
  let fixture: TestPluginContext | undefined;

  afterEach(() => {
    fixture?.unmount();

    fixture = undefined;
  });

  it('gives each plugin context its own class for the same type, and the package class without extensions', () => {
    const replies = createTestInterfaceReplies(WIREGUARD_REPLIES);
    const first = contextWith(replies);
    const second = contextWith(replies);
    const plain = contextWith(replies);

    try {
      const firstWireguard = collectionOf(
        createInterfaces(first.context, {plugins: [wireguardPlugin('first', FirstWireguardEntity)]}),
      ).get('Wireguard1');
      const secondWireguard = collectionOf(
        createInterfaces(second.context, {plugins: [wireguardPlugin('second', SecondWireguardEntity)]}),
      ).get('Wireguard1');
      const plainWireguard = collectionOf(createInterfaces(plain.context)).get('Wireguard1');

      expect(firstWireguard).toBeInstanceOf(FirstWireguardEntity);
      expect(secondWireguard).toBeInstanceOf(SecondWireguardEntity);
      expect(secondWireguard).not.toBeInstanceOf(FirstWireguardEntity);
      expect(plainWireguard).toBeInstanceOf(WireguardEntity);
      expect(plainWireguard).not.toBeInstanceOf(FirstWireguardEntity);
      expect(plainWireguard).not.toBeInstanceOf(SecondWireguardEntity);
    } finally {
      first.unmount();
      second.unmount();
      plain.unmount();
    }
  });

  it('builds the extension classes again for every reply set, as given at the call', async () => {
    fixture = contextWith();

    const plugins = [wireguardPlugin('first', FirstWireguardEntity)];
    const interfaces = createInterfaces(fixture.context, {plugins});
    const emitted = firstValueFrom(interfaces.collection$.pipe(toArray()));

    plugins.length = 0;

    fixture.interfaces.setReplies(createTestInterfaceReplies(WIREGUARD_REPLIES));
    fixture.unmount();

    const [replayed, next] = await emitted;

    expect(replayed?.get('Wireguard1')).toBeInstanceOf(FirstWireguardEntity);
    expect(next?.get('Wireguard1')).toBeInstanceOf(FirstWireguardEntity);
  });

  it('replaces a built-in class', () => {
    fixture = contextWith();

    const plugin: ModelPlugin = {name: 'labeled', replace: [replaceEntityClass(VlanEntity, LabeledVlanEntity)]};
    const collection = collectionOf(createInterfaces(fixture.context, {plugins: [plugin]}));

    expect(collection.get('GigabitEthernet0/Vlan1')).toBeInstanceOf(LabeledVlanEntity);
  });

  it.each(WRONG_EXTENSIONS)(
    'throws from the call for $name, before any reply exists',
    ({plugin, message}) => {
      fixture = createTestPluginContext({device: {info: deviceInfoFrom(showVersion)}});

      const {context} = fixture;

      expect(() => createInterfaces(context, {plugins: [plugin]})).toThrow(message);
    },
  );
});
