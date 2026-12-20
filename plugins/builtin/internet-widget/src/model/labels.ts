import {CUSTOM_INTERFACE_TYPE, DEVICE_INTERFACE_TYPE, type EntityStatus, INTERLAYER_NAME} from '@rci-tools/interfaces';

export const KNOWN_TYPE_PARTS: readonly string[] = [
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
