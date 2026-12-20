import {describe, expect, it} from 'vitest';
import {createCollection} from '../fixtures/model-fixture';
import {getGlobal} from './global';

describe('getGlobal', () => {
  it('reads the Isp capability configuration for modeled WAN entities', () => {
    const collection = createCollection();
    const wifi = collection.get('WifiMaster0/WifiStation0');
    const ethernet = collection.get('GigabitEthernet1');

    if (!wifi || !ethernet) {
      throw new Error('expected dev_3811 WAN entities');
    }

    expect(getGlobal(wifi)).toEqual({order: 0});
    expect(getGlobal(ethernet)).toEqual({order: 1});
  });

  it('uses the temporary DTO fallback for the unmodeled MwsMobile WAN entity', () => {
    const collection = createCollection();
    const mobile = collection.get('MwsMobile10');

    expect(mobile?.getTypeInfo().parts).toEqual(['MwsMobile']);
    expect(mobile?.getTypeInfo().parts[0]).toBe('MwsMobile');
    expect(mobile ? getGlobal(mobile) : null).toEqual({order: 2});
  });

  it('returns null when no enabled global configuration exists', () => {
    const collection = createCollection();
    const radio = collection.get('WifiMaster0');

    if (!radio) {
      throw new Error('expected dev_3811 WifiMaster0 entity');
    }

    expect(getGlobal(radio)).toBeNull();
  });
});
