import {
  CUSTOM_INTERFACE_TYPE,
  DEVICE_INTERFACE_TYPE,
  type EntityStatus,
  INTERLAYER_NAME,
  type InterfaceEntityType,
  STATUS_TYPE,
  type StatusType,
  WIFI_BAND,
  WifiStationEntity,
} from '@rci-tools/interfaces';
import type {WanConnection} from './connections';

export const KNOWN_TYPE_PARTS: readonly string[] = [
  'MwsMobile',
  ...Object.values(INTERLAYER_NAME),
  ...Object.values(DEVICE_INTERFACE_TYPE),
  ...Object.values(CUSTOM_INTERFACE_TYPE),
];

const knownTypeParts = new Set(KNOWN_TYPE_PARTS);

export const statusKey = (status: EntityStatus): string => `status.${status}`;

export const typeLabel = (parts: readonly string[], translate: (key: string) => string): string => {
  return parts
    .map((part) => knownTypeParts.has(part) ? translate(`type.${part}`) : part)
    .join(' / ');
};

export const entityTypeLabel = (entity: InterfaceEntityType, translate: (key: string) => string): string => {
  if (entity instanceof WifiStationEntity) {
    return entity.getBand() === WIFI_BAND.BAND_2_GHZ
      ? translate('type.wifi.2ghz')
      : translate('type.wifi.5ghz');
  }

  return typeLabel(entity.getTypeInfo().parts, translate);
};

export const connectionName = (connection: WanConnection, translate: (key: string) => string): string => {
  const savedName = connection.root.description.readConfig().trim();

  return savedName === '' ? entityTypeLabel(connection.root, translate) : savedName;
};

export type StatusBadgeTone = 'success' | 'danger' | 'neutral';

export const statusTone = (type: StatusType): StatusBadgeTone => {
  if (type === STATUS_TYPE.SUCCESS) {
    return 'success';
  }

  if (type === STATUS_TYPE.WARNING) {
    return 'danger';
  }

  return 'neutral';
};
