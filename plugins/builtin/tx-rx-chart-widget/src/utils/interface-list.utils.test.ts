import {createInterfaces} from '@mndw/sdk/interfaces';
import {createTestInterfaceReplies, createTestPluginContext} from '@mndw/sdk/testing';
import {afterEach, describe, expect, it} from 'vitest';
import capture from '../fixtures/interfaces.dev3811.json';
import {toInterfaceList} from './interface-list.utils';

type Entries = Record<string, Record<string, unknown>>;

let unmount: (() => void) | null = null;

function listFor(change: (show: Entries, sc: Entries) => void = () => undefined) {
  const show = structuredClone(capture.show) as Entries;
  const sc = structuredClone(capture.sc) as Entries;

  change(show, sc);

  const testContext = createTestPluginContext({
    device: {interfaces: {replies: createTestInterfaceReplies({show, sc, ipoe: {}})}},
  });
  const collection = createInterfaces(testContext.context).collection;

  unmount = () => testContext.unmount();

  if (collection === null) {
    throw new Error('The test replies built no collection');
  }

  return toInterfaceList(collection);
}

afterEach(() => {
  unmount?.();

  unmount = null;
});

describe('toInterfaceList', () => {
  it('keeps only the Ip and Ip6 interfaces, by id, in the device order', () => {
    const list = listFor((show) => {
      show.Tunnel6 = {...show.GigabitEthernet1, id: 'Tunnel6', traits: ['Ip6']};
    });

    expect(list.map((item) => item.id)).toEqual([
      'GigabitEthernet0/Vlan1',
      'GigabitEthernet1',
      'WifiMaster0/AccessPoint1',
      'WifiMaster0/WifiStation0',
      'Bridge0',
      'Wireguard0',
      'Tunnel6',
    ]);
  });

  it('labels with the saved description, and leaves it empty when none is saved', () => {
    const list = listFor((_show, sc) => {
      sc.Bridge0 = {...sc.Bridge0, description: ' Home LAN '};
    });
    const description = (id: string): string | undefined => list.find((item) => item.id === id)?.description;

    expect(description('Bridge0')).toBe('Home LAN');
    // The live description of the station is not used: the picker follows the saved configuration.
    expect(description('WifiMaster0/WifiStation0')).toBe('');
    expect(description('WifiMaster0/AccessPoint1')).toBe('');
  });
});
