import {type InterfaceEntityType, Isp} from '@rci-tools/interfaces';

export interface GlobalConfiguration {
  order: number;
}

/**
 * The saved `ip global` order of an interface that can be an internet connection. Outside router mode the device
 * keeps the saved value but does not use it, so nothing is a main connection then.
 */
export const getGlobal = (entity: InterfaceEntityType): GlobalConfiguration | null => {
  const isp = entity.get(Isp);

  if (!isp || !entity.ctx.isInRouterMode()) {
    return null;
  }

  const {isEnabled, order} = isp.global.readConfig();

  return isEnabled && order >= 0 ? {order} : null;
};
