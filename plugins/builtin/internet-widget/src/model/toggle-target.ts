import type {WanConnectionKind} from './connections';

export const TOGGLE_TARGET: Record<WanConnectionKind, 'self'> = {
  ethernet: 'self',
  ppp: 'self',
  wifi: 'self',
  mobile: 'self',
  dsl: 'self',
  other: 'self',
};
