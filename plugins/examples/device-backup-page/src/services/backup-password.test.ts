import {describe, expect, it, vi} from 'vitest';
import type {PluginRciManager} from '@mndw/sdk';
import {readBackupPassword} from './backup-password';

const rciAnswering = (result: () => Promise<unknown>): PluginRciManager => {
  return {query: vi.fn(result)} as unknown as PluginRciManager;
};

describe('the backup password state', () => {
  it('asks the router for the backup status through the browser session', async () => {
    const rci = rciAnswering(() => Promise.resolve({'password-set': true, 'state': 'idle'}));

    await readBackupPassword(rci);

    expect(rci.query).toHaveBeenCalledWith({path: 'show.system.backup.status'}, undefined);
  });

  it.each([
    [{'password-set': true}, 'set'],
    [{'password-set': false}, 'not-set'],
    [{state: 'idle'}, 'unsupported'],
    [undefined, 'unsupported'],
  ])('reads %j as %s', async (answer, state) => {
    expect(await readBackupPassword(rciAnswering(() => Promise.resolve(answer)))).toBe(state);
  });

  it('says the firmware has no full backup when the router answers 404', async () => {
    const rci = rciAnswering(() => Promise.reject(Object.assign(new Error('not found'), {status: 404})));

    expect(await readBackupPassword(rci)).toBe('unsupported');
  });

  it('does not take a failed request for a missing feature', async () => {
    const rci = rciAnswering(() => Promise.reject(new Error('network')));

    expect(await readBackupPassword(rci)).toBe('unknown');
  });
});
