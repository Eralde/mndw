import type {InterfaceCollection} from '@rci-tools/interfaces';
import type {NetworkInterface} from '../types/rci.types';

/** The interfaces that carry IP traffic, labelled for the picker, in the device's order. */
export function toInterfaceList(collection: InterfaceCollection): NetworkInterface[] {
  return collection.deviceEntities
    .filter((entity) => entity.hasTrait('Ip') || entity.hasTrait('Ip6'))
    .map((entity) => ({
      id: entity.name,
      description: entity.description.readConfig().trim(),
    }));
}
