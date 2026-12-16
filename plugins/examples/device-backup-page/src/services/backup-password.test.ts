import {describe, expect, it, vi} from 'vitest';
import type {PluginRciManager} from '@mndw/sdk';
import {readBackupPassword, setBackupPassword} from './backup-password';

const rciAnswering = (result: () => Promise<unknown>): PluginRciManager => {
  return {query: vi.fn(result)} as unknown as PluginRciManager;
};

const PROBE = {path: 'probe', data: 'system backup password set'};
const STATUS = {path: 'show.system.backup.status'};

/** A router that answers the probe and the status separately; a function or a value, a rejection for an Error. */
const rciRouting = (probe: unknown, status: unknown): PluginRciManager => {
  const answer = (value: unknown): Promise<unknown> => {
    const settled = typeof value === 'function' ? (value as () => unknown)() : value;

    return settled instanceof Error ? Promise.reject(settled) : Promise.resolve(settled);
  };

  return {
    query: vi.fn((query: {path: string}) => answer(query.path === 'probe' ? probe : status)),
  } as unknown as PluginRciManager;
};

const paths = (rci: PluginRciManager): string[] => {
  return vi.mocked(rci.query).mock.calls.map(([query]) => (query as {path: string}).path);
};

describe('the security key state', () => {
  it('asks whether the firmware knows the command, then for the backup status, through the browser session', async () => {
    const rci = rciRouting({found: true}, {'password-set': true, 'state': 'idle'});

    await readBackupPassword(rci);

    expect(rci.query).toHaveBeenNthCalledWith(1, PROBE, undefined);
    expect(rci.query).toHaveBeenNthCalledWith(2, STATUS, undefined);
  });

  it.each([
    [{'password-set': true}, 'set'],
    [{'password-set': false}, 'not-set'],
    [{state: 'idle'}, 'unsupported'],
    [undefined, 'unsupported'],
  ])('reads the status %j as %s once the probe found the command', async (answer, state) => {
    expect(await readBackupPassword(rciRouting({found: true}, answer))).toBe(state);
  });

  it('says the firmware has no full backup when the probe finds no command, and reads no status', async () => {
    const rci = rciRouting({found: false}, {'password-set': true});

    expect(await readBackupPassword(rci)).toBe('unsupported');
    expect(paths(rci)).toEqual(['probe']);
  });

  it('says the firmware has no full backup when the status answers 404 after the probe found the command', async () => {
    const rci = rciRouting({found: true}, Object.assign(new Error('not found'), {status: 404}));

    expect(await readBackupPassword(rci)).toBe('unsupported');
  });

  it.each([
    ['a failed probe', new Error('network')],
    ['a probe the router does not know', Object.assign(new Error('not found'), {status: 404})],
    ['an answer without the found flag', {}],
    ['no answer', undefined],
  ])('does not take %s for a missing feature', async (_name, probe) => {
    const rci = rciRouting(probe, {'password-set': true});

    expect(await readBackupPassword(rci)).toBe('unknown');
    expect(paths(rci)).toEqual(['probe']);
  });

  it('does not take a failed status request for a missing feature', async () => {
    expect(await readBackupPassword(rciRouting({found: true}, new Error('network')))).toBe('unknown');
  });

  it('asks the router about the command once per session, and again after an answer that settled nothing', async () => {
    const rci = rciRouting({found: true}, {'password-set': true});

    await readBackupPassword(rci);
    await readBackupPassword(rci);

    expect(paths(rci)).toEqual(['probe', 'show.system.backup.status', 'show.system.backup.status']);

    const failing = rciRouting(new Error('network'), {'password-set': true});

    await readBackupPassword(failing);
    await readBackupPassword(failing);

    expect(paths(failing)).toEqual(['probe', 'probe']);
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
