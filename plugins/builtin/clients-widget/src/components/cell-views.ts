import type {RssiQuality} from './rssi.js';

export const DASH = '—';

export interface TitledText {
  text: string;
  title?: string;
}

export interface AddressView {
  /** The IP, or the dash for an offline row and for a row without an IP. */
  primary: string;
  mac: string;
}

export interface LinkStatusView {
  tone: 'up' | 'down' | 'unavailable';
  label: string;
}

export interface WakeActionView {
  label: string;
  ariaLabel: string;
  /**
   * Read inside the cell, so that a request starting or finishing redraws this button only. The column
   * definitions must not depend on it: a new columns array makes the table rebuild all of its rows.
   */
  isSending: () => boolean;
  onWake: () => void;
}

export interface ClientOpenView {
  ariaLabel: string;
  onOpen: () => void;
}

export interface ClientNameView {
  displayName: string;
  link: LinkStatusView;
  /** Present on offline rows only. */
  wake?: WakeActionView;
  /** Present when the host can open client settings. */
  open?: ClientOpenView;
}

export interface WirelessConnectionView {
  kind: 'wireless';
  label: string;
  rssi: string;
  rate: string;
  quality: RssiQuality;
  title?: string;
}

/** An offline client's last known connection: the icon of the link, and the sentence a person reads for it. */
export interface RememberedConnectionView {
  kind: 'remembered';
  icon: 'wifi' | 'ethernet-port';
  text: string;
}

export type ConnectionView =
  | {kind: 'none'}
  | RememberedConnectionView
  | WirelessConnectionView
  | {kind: 'wired'; speed: string; port: string};
