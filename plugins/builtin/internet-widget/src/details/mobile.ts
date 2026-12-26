import {Mobile, SIM_CARD_STATE, SimMobile} from '@rci-tools/interfaces';
import {showValue} from '../model/show.js';
import {IP_ROWS} from './ip.js';
import {TRAFFIC_ROWS} from './traffic.js';
import {numberOf, textOf} from './text.js';
import type {DetailRow} from './types.js';

export const SIM_STATE_VALUES: readonly string[] = Object.values(SIM_CARD_STATE).filter((state) => state !== '');

const simStates = new Set(SIM_STATE_VALUES);

/**
 * The type-specific lines of a modem. The `Mobile` getters answer where the entity has the capability; an entity
 * without it (`MwsMobile`) is read from `show interface` by the same key.
 */
export const MOBILE_ROWS: readonly DetailRow[] = [
  {
    id: 'operator',
    value: ({conn}) => {
      const mobile = conn.root.get(Mobile);

      return textOf(mobile === undefined ? showValue(conn.root, 'operator') : mobile.getCurrentOperatorName());
    },
  },
  {
    id: 'network-type',
    value: ({conn}) => {
      const mobile = conn.root.get(Mobile);

      return textOf(mobile === undefined ? showValue(conn.root, 'mobile') : mobile.getCurrentStandard());
    },
  },
  {
    id: 'signal-level',
    value: ({conn}) => {
      const mobile = conn.root.get(Mobile);
      const level = mobile === undefined
        ? numberOf(showValue(conn.root, 'signal-level'))
        : mobile.getCurrentSignalLevel();

      return level !== null && level > 0 ? String(level) : null;
    },
  },
  {
    id: 'apn',
    value: ({conn}) => {
      const mobile = conn.root.get(Mobile);

      return textOf(mobile === undefined ? showValue(conn.root, 'apn') : mobile.getCurrentApn());
    },
  },
  {
    id: 'modem',
    value: ({conn}) => {
      const mobile = conn.root.get(Mobile);

      return textOf(mobile === undefined ? showValue(conn.root, 'product') : mobile.getCurrentModemName());
    },
  },
  {
    id: 'sim',
    value: ({conn, format}) => {
      const mobile = conn.root.get(Mobile);
      const state = textOf(mobile instanceof SimMobile ? mobile.getSimState() : showValue(conn.root, 'sim'));

      if (state === null) {
        return null;
      }

      return simStates.has(state) ? format.t(`detail.sim.${state}`) : state;
    },
  },
  {
    id: 'connection-state',
    value: ({conn}) => textOf(showValue(conn.root, 'connection-state')),
  },
  ...IP_ROWS,
  ...TRAFFIC_ROWS,
];
