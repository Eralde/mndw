import type {InterfaceEntityType} from '@rci-tools/interfaces';

export const showValue = (entity: InterfaceEntityType, key: string): unknown => {
  return entity.dto.show[key];
};
