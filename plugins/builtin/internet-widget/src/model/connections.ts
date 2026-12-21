import {
  INTERLAYER_NAME,
  type InterfaceCollection,
  type InterfaceEntityType,
  IpoeEntity,
  L2tpEntity,
  NETWORK_ROLE,
  type PortEntity,
  PppoeEntity,
  PptpEntity,
  WifiStationEntity,
} from '@rci-tools/interfaces';
import {type GlobalConfiguration, getGlobal} from './global';

export type WanConnectionKind = 'ethernet' | 'ppp' | 'wifi' | 'mobile' | 'dsl' | 'other';

type Ip46ConnectionChild = ReturnType<InterfaceEntityType['getIp46Children']>[number];

export interface WanConnection {
  id: string;
  root: InterfaceEntityType;
  kind: WanConnectionKind;
  via: InterfaceEntityType | null;
  port: PortEntity | null;
  ip46: Ip46ConnectionChild | null;
  order: number;
}

type TunnelEntity = PppoeEntity | PptpEntity | L2tpEntity;

export const isTunnel = (entity: InterfaceEntityType): entity is TunnelEntity => {
  return entity instanceof PppoeEntity || entity instanceof PptpEntity || entity instanceof L2tpEntity;
};

const getKind = (root: InterfaceEntityType): WanConnectionKind => {
  if (root.hasTrait('Mobile')) {
    return 'mobile';
  }

  if (root instanceof WifiStationEntity) {
    return 'wifi';
  }

  if (isTunnel(root)) {
    return 'ppp';
  }

  const firstTypePart = root.getTypeInfo().parts[0];

  if (firstTypePart === INTERLAYER_NAME.IPVC) {
    return 'dsl';
  }

  if (firstTypePart === INTERLAYER_NAME.IPOE) {
    return 'ethernet';
  }

  return 'other';
};

const getPort = (root: InterfaceEntityType, via: InterfaceEntityType | null): PortEntity | null => {
  if (root instanceof IpoeEntity) {
    return root.getInetPort();
  }

  if (via instanceof IpoeEntity) {
    return via.getInetPort();
  }

  return null;
};

export const buildConnections = (collection: InterfaceCollection): WanConnection[] => {
  const globalCandidates: Array<{entity: InterfaceEntityType; global: GlobalConfiguration}> = [];

  for (const entity of collection) {
    const global = getGlobal(entity);

    if (global) {
      globalCandidates.push({entity, global});
    }
  }

  const globalCandidateNames = new Set(globalCandidates.map(({entity}) => entity.name));
  const candidates = globalCandidates.filter(({entity}) => {
    if (!entity.hasTrait('Ip46')) {
      return true;
    }

    const parentSeparator = entity.name.lastIndexOf('/');

    if (parentSeparator < 0) {
      return true;
    }

    const parentName = entity.name.slice(0, parentSeparator);

    return !globalCandidateNames.has(parentName);
  });
  const candidateNames = new Set(candidates.map(({entity}) => entity.name));
  const foldedNames = new Set<string>();
  const connections = candidates.map(({entity: root, global}): WanConnection => {
    const via = isTunnel(root) ? root.getViaEntity() : null;

    if (isTunnel(root) && root.roles.hasRole(NETWORK_ROLE.INET) && via && candidateNames.has(via.name)) {
      foldedNames.add(via.name);
    }

    return {
      id: root.name,
      root,
      kind: getKind(root),
      via,
      port: getPort(root, via),
      ip46: root.getIp46Children()[0] ?? null,
      order: global.order,
    };
  });

  return connections
    .filter((connection) => !foldedNames.has(connection.root.name))
    .sort((left, right) => {
      if (left.order !== right.order) {
        return left.order - right.order;
      }

      if (left.root.name < right.root.name) {
        return -1;
      }

      if (left.root.name > right.root.name) {
        return 1;
      }

      return 0;
    });
};
