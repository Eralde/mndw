import type {Status, Zone} from './api';

export type TileBackendDown = 'unavailable' | 'not-approved';

export type TileLastStatus =
  | {kind: 'never'}
  | {kind: 'running'}
  | {kind: 'ok'; at: string}
  | {kind: 'failed'; at: string}
  | {kind: 'unconfirmed'; at: string}
  | {kind: 'missed'; at: string};

export type TileStatus =
  | {kind: 'backend-unavailable'}
  | {kind: 'not-approved'}
  | {kind: 'ready'; last: TileLastStatus; next: string | null; zone: Zone};

function missedAfterLast(status: Status): string | null {
  if (status.missed === null) {
    return null;
  }

  if (status.last === null) {
    return status.missed;
  }

  return Date.parse(status.missed) > Date.parse(status.last.finishedAt) ? status.missed : null;
}

/** Projects the fields the dashboard tile needs from the backup status response. */
export function tileStatus(status: Status | null, down: TileBackendDown | null): TileStatus | null {
  if (down === 'not-approved') {
    return {kind: 'not-approved'};
  }

  if (down === 'unavailable') {
    return {kind: 'backend-unavailable'};
  }

  if (status === null) {
    return null;
  }

  let last: TileLastStatus;
  const missed = missedAfterLast(status);

  if (status.run.running) {
    last = {kind: 'running'};
  } else if (missed !== null) {
    last = {kind: 'missed', at: missed};
  } else if (status.last === null) {
    last = {kind: 'never'};
  } else if (status.last.unconfirmed) {
    last = {kind: 'unconfirmed', at: status.last.finishedAt};
  } else if (status.last.ok) {
    last = {kind: 'ok', at: status.last.finishedAt};
  } else {
    last = {kind: 'failed', at: status.last.finishedAt};
  }

  return {kind: 'ready', last, next: status.next, zone: status.zone};
}
