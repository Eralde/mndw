import {DslEntity, type InterfaceEntityType, PortEntity} from '@rci-tools/interfaces';

export type LinkStatus = 'up' | 'down' | 'unknown';
export type Duplex = 'full' | 'half';
export type DslTechnology = 'ADSL' | 'VDSL';

/** View state of one switchport's interface. */
export interface LinkInfo {
  readonly status: LinkStatus;
  readonly speedMbps: number | null;
  readonly duplex: Duplex | null;
  readonly autoNegotiation: boolean | null;
  readonly flowControl: boolean | null;
  readonly eee: boolean | null;
  readonly lastChangeSeconds: number | null;
  /** Only a DSL port with a link has one; the port row shows it where other ports show their duplex. */
  readonly dslTechnology: DslTechnology | null;
  readonly role: 'inet' | null;
  readonly activeMedium: 'ethernet' | 'sfp' | '';
}

const NO_PORT_FIELDS = {
  speedMbps: null,
  duplex: null,
  autoNegotiation: null,
  flowControl: null,
  eee: null,
  lastChangeSeconds: null,
  dslTechnology: null,
  role: null,
  activeMedium: '',
} as const;

// The role comes from the saved configuration of other interfaces, which the device may leave incomplete. A role that
// cannot be read costs the WAN marker, not the link state.
function wanRoleOf(entity: PortEntity): 'inet' | null {
  try {
    return entity.isWanPort() ? 'inet' : null;
  } catch {
    return null;
  }
}

/** View state of one switchport's interface; null when the device has no such interface. */
export function linkFromEntity(entity: InterfaceEntityType | null): LinkInfo | null {
  if (entity === null) {
    return null;
  }

  const status = entity.status.link ? 'up' : 'down';

  if (entity instanceof PortEntity) {
    const link = entity.link;

    return {
      status,
      // The device reports `0` for a port that negotiated nothing.
      speedMbps: link.speedMbps !== null && link.speedMbps > 0 ? link.speedMbps : null,
      duplex: link.duplex === 'full' || link.duplex === 'half' ? link.duplex : null,
      autoNegotiation: link.autoNegotiation,
      flowControl: link.flowControl,
      eee: link.eee,
      lastChangeSeconds: link.lastChangeSeconds,
      dslTechnology: null,
      role: wanRoleOf(entity),
      activeMedium: entity.medium ?? '',
    };
  }

  if (entity instanceof DslEntity && status === 'up') {
    const opmode = entity.getCurrentOpmode().toLowerCase();

    return {...NO_PORT_FIELDS, status, dslTechnology: opmode.includes('adsl') ? 'ADSL' : 'VDSL'};
  }

  return {...NO_PORT_FIELDS, status};
}
