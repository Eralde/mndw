import {describe, expect, it, vi} from 'vitest';
import type {PluginRciManager} from '@mndw/sdk';
import {readBackupPassword, setBackupPassword} from './backup-password';

const rciAnswering = (result: () => Promise<unknown>): PluginRciManager => {
  return {query: vi.fn(result)} as unknown as PluginRciManager;
};

describe('the security key state', () => {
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

describe('setting the security key', () => {
  it.each([
    ['an empty reply', {}],
    ['no reply', undefined],
    ['a message status', {system: {backup: {password: {set: {status: [{status: 'message', message: 'done'}]}}}}}],
  ])('counts %s as success', async (_name, reply) => {
    expect(await setBackupPassword(rciAnswering(() => Promise.resolve(reply)), 'key')).toBe(true);
  });

  it.each([
    ['an error status', {system: {backup: {password: {set: {status: [{status: 'error', message: 'no'}]}}}}}],
    ['a failed request', new Error('network')],
  ])('counts %s as failure', async (_name, outcome) => {
    const rci = rciAnswering(() => outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome));

    expect(await setBackupPassword(rci, 'key')).toBe(false);
  });
});
