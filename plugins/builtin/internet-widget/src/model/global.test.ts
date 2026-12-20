import {type DeviceResponses, Isp} from '@rci-tools/interfaces';
import {describe, expect, it} from 'vitest';
import {DEV3811_RESPONSES, createCollection} from '../fixtures/model-fixture';
import {getGlobal} from './global';

describe('getGlobal', () => {
  it('reads the Isp capability configuration for modeled WAN entities', () => {
    const collection = createCollection();
    const wifi = collection.get('WifiMaster0/WifiStation0');
    const ethernet = collection.get('GigabitEthernet1');

    if (!wifi || !ethernet) {
      throw new Error('expected WAN entities');
    }

    expect(getGlobal(wifi)).toEqual({order: 0});
    expect(getGlobal(ethernet)).toEqual({order: 1});
  });

  it('reads the global order of the unmodelled MwsMobile WAN entity through its Isp capability', () => {
    const collection = createCollection();
    const mobile = collection.get('MwsMobile10');

    expect(mobile?.getTypeInfo().parts).toEqual(['MwsMobile']);
    expect(mobile?.get(Isp)).toBeDefined();
    expect(mobile ? getGlobal(mobile) : null).toEqual({order: 2});
  });

  it('does not read the saved global order of an entity without the Isp capability', () => {
    const responses = structuredClone(DEV3811_RESPONSES) as {show: Record<string, {traits?: string[]}>};

    responses.show.MwsMobile10 = {...responses.show.MwsMobile10, traits: []};

    const mobile = createCollection(responses as unknown as DeviceResponses).get('MwsMobile10');

    expect(mobile?.get(Isp)).toBeUndefined();
    expect(mobile ? getGlobal(mobile) : null).toBeNull();
  });

  it.each(['ap', 'extender'])('returns null for every entity in %s mode', (mode) => {
    const collection = createCollection(DEV3811_RESPONSES, mode);

    expect(collection.get('GigabitEthernet1')?.get(Isp)?.global.readConfig().isEnabled).toBe(true);

    for (const entity of collection) {
      expect(getGlobal(entity), entity.name).toBeNull();
    }
  });

  it('returns null when no enabled global configuration exists', () => {
    const collection = createCollection();
    const radio = collection.get('WifiMaster0');

    if (!radio) {
      throw new Error('expected WifiMaster0 entity');
    }

    expect(getGlobal(radio)).toBeNull();
  });
});
