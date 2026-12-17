import type {MndwSwitchportColor, MndwSwitchportCombo, MndwSwitchportType} from '@mndw/ui';
import type {MwsMemberPort} from '../../api/rci.types';

/** What `<mndw-switchport>` needs to draw one port. */
export interface PortPicture {
  type: MndwSwitchportType;
  color: MndwSwitchportColor;
  combo: MndwSwitchportCombo;
}

/** Width class of the picture column: it is as wide as the widest picture in the list. */
export type PortPictureColumn = 'single' | 'combo';

const KNOWN_COLORS: readonly string[] = ['blue', 'gray', 'orange'];
const ETHERNET_APPEARANCE = /^([a-z]+)-rj45(\/sfp)?$/;

const PLAIN_SOCKET: PortPicture = {type: 'ethernet', color: 'gray', combo: 'none'};

const isKnownColor = (value: string): value is MndwSwitchportColor => KNOWN_COLORS.includes(value);

/**
 * Turns the device's `appearance` string into a picture. The device sends more colors than the element draws
 * (`yellow-rj45`), and `default` or a missing value for ports it does not describe; all of those become a plain gray
 * Ethernet socket rather than an empty slot.
 */
export function parsePortAppearance(appearance: string | null): PortPicture {
  const value = appearance?.trim().toLowerCase() ?? '';

  if (value === 'sfp') {
    return {type: 'sfp', color: 'gray', combo: 'none'};
  }

  const match = ETHERNET_APPEARANCE.exec(value);

  if (match === null) {
    return PLAIN_SOCKET;
  }

  const color = isKnownColor(match[1]) ? match[1] : 'gray';

  return {type: 'ethernet', color, combo: match[2] === undefined ? 'none' : 'ethernet-sfp'};
}

/** A combo picture is about twice as wide as a single one, so the column grows only when a combo is present. */
export function portPictureColumn(ports: readonly Pick<MwsMemberPort, 'appearance'>[]): PortPictureColumn {
  return ports.some((port) => parsePortAppearance(port.appearance).combo !== 'none') ? 'combo' : 'single';
}
