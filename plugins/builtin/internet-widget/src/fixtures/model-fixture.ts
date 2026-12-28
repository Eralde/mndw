import {
  type DeviceProfile,
  type DeviceResponses,
  type InterfaceCollection,
  createEntityModel,
} from '@rci-tools/interfaces';
import dev3811Ipoe from './dev3811.ipoe.json';
import dev3811Sc from './dev3811.sc.json';
import dev3811Show from './dev3811.show.json';

export const DEV3811_RESPONSES: DeviceResponses = {
  show: dev3811Show,
  sc: dev3811Sc,
  ipoe: dev3811Ipoe,
};

export const createCollection = (
  responses: DeviceResponses = DEV3811_RESPONSES,
  mode: string = 'router',
): InterfaceCollection => {
  const runtime: DeviceProfile = {mode, components: {}, features: {}};

  return createEntityModel({runtime: () => runtime}).fromResponses(responses);
};
