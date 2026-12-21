import {describe, expect, it} from 'vitest';
import {statusOf} from '../test-support/wire';
import {tileStatus} from './tile-status';

describe('tileStatus', () => {
  it('reports a backup that has never run', () => {
    expect(tileStatus(statusOf('status-new'), null)).toEqual({
      kind: 'ready',
      last: {kind: 'never'},
      next: null,
      zone: {known: false, name: 'UTC'},
    });
  });

  it('reports a run in progress before the previous result', () => {
    const status = statusOf('status-ok', (body) => {
      body.run.running = true;
      body.run.phase = 'copying';
    });

    expect(tileStatus(status, null)?.last).toEqual({kind: 'running'});
  });

  it('reports the confirmed result and scheduled next run', () => {
    expect(tileStatus(statusOf('status-ok'), null)).toEqual({
      kind: 'ready',
      last: {kind: 'ok', at: '2026-12-13T03:30:14Z', tone: 'success'},
      next: '2026-12-14T03:30:00Z',
      zone: {known: false, name: 'UTC'},
    });
  });

  it('reports a failed run', () => {
    expect(tileStatus(statusOf('status-failed'), null)?.last).toEqual({
      kind: 'failed',
      at: '2026-12-13T03:30:14Z',
      tone: 'error',
    });
  });

  it('reports a kept copy that was not confirmed', () => {
    const status = statusOf('status-ok', (body) => {
      body.last.ok = false;
      body.last.unconfirmed = true;
    });

    expect(tileStatus(status, null)?.last).toEqual({
      kind: 'unconfirmed',
      at: '2026-12-13T03:30:14Z',
      tone: 'warning',
    });
  });

  it('reports a missed slot newer than the last backup', () => {
    const status = statusOf('status-ok', (body) => {
      body.missed = '2026-12-14T03:30:00Z';
      body.next = '2026-12-15T03:30:00Z';
    });

    expect(tileStatus(status, null)?.last).toEqual({kind: 'missed', at: '2026-12-14T03:30:00Z'});
  });

  it('reports a backend that does not answer', () => {
    expect(tileStatus(null, 'unavailable')).toEqual({kind: 'backend-unavailable'});
  });

  it('reports a backend that is not approved', () => {
    expect(tileStatus(null, 'not-approved')).toEqual({kind: 'not-approved'});
  });
});
