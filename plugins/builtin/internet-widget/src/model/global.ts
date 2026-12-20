import {type InterfaceEntityType, Isp} from '@rci-tools/interfaces';

export interface GlobalConfiguration {
  order: number;
}

const asRecord = (value: unknown): Record<string, unknown> | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
};

const asNumber = (value: unknown): number | null => {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return null;
  }

  const parsed = typeof value === 'string' ? Number(value) : value;

  return Number.isFinite(parsed) ? parsed : null;
};

export const getGlobal = (entity: InterfaceEntityType): GlobalConfiguration | null => {
  const isp = entity.get(Isp);

  if (isp) {
    const configuration = isp.global.readConfig();
    const order = asNumber(configuration.order);

    if (!configuration.isEnabled || order === null || order < 0) {
      return null;
    }

    return {order};
  }

  // Temporary G1 fallback: remove when rci-tools adds Isp to WAN-capable entity classes.
  const ip = asRecord(entity.dto.sc.ip);
  const global = asRecord(ip?.global);
  const order = asNumber(global?.order);

  if (order === null || order < 0) {
    return null;
  }

  return {order};
};
