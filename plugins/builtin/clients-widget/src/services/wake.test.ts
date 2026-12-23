import type {PluginRciManager} from '@mndw/sdk';
import {describe, expect, it, vi} from 'vitest';
import {WakeError, buildWakeQuery, wakeClient} from './wake.js';

function rciReplying(reply: unknown): {rci: PluginRciManager; query: ReturnType<typeof vi.fn>} {
  const query = vi.fn().mockResolvedValue(reply);

  return {rci: {query} as unknown as PluginRciManager, query};
}

const STATUS_OK = {status: [{status: 'message', code: '0', ident: 'Core::Hotspot', message: 'sent'}]};
const STATUS_ERROR = {status: [{status: 'error', code: '7274496', ident: 'Core::Hotspot', message: 'host not found'}]};

describe('buildWakeQuery', () => {
  it('addresses `ip hotspot wake` with the lowercase MAC and nothing else', () => {
    expect(buildWakeQuery('02:7D:4A:91:C3:54')).toEqual({path: 'ip.hotspot.wake', data: {mac: '02:7d:4a:91:c3:54'}});
  });
});

describe('wakeClient', () => {
  it('sends the wake command alone, with no configuration save, and resolves on an accepted reply', async () => {
    const {rci, query} = rciReplying(STATUS_OK);

    await expect(wakeClient(rci, '02:7d:4a:91:c3:54')).resolves.toBeUndefined();

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({path: 'ip.hotspot.wake', data: {mac: '02:7d:4a:91:c3:54'}}, undefined);
  });

  it('passes the abort signal to the request', async () => {
    const {rci, query} = rciReplying(STATUS_OK);
    const {signal} = new AbortController();

    await wakeClient(rci, '02:7d:4a:91:c3:54', signal);

    expect(query).toHaveBeenCalledWith(expect.anything(), {signal});
  });

  it.each([
    ['empty', ''],
    ['too short', '02:7d:4a:91:c3'],
    ['too long', '02:7d:4a:91:c3:54:ff'],
    ['dash separated', '02-7d-4a-91-c3-54'],
    ['not hex', '02:7d:4a:91:c3:zz'],
    ['carrying a command', '02:7d:4a:91:c3:54"}'],
  ])('never sends a MAC that is %s', async (_label, mac) => {
    const {rci, query} = rciReplying(STATUS_OK);

    await expect(wakeClient(rci, mac)).rejects.toMatchObject({failure: 'invalid-mac'});

    expect(query).not.toHaveBeenCalled();
  });

  it('rejects with the device\'s error text', async () => {
    const {rci} = rciReplying(STATUS_ERROR);

    await expect(wakeClient(rci, '02:7d:4a:91:c3:54')).rejects.toMatchObject({
      failure: 'rejected',
      reason: 'host not found',
    });
  });

  it('rejects with no reason when the device error carries no text', async () => {
    const {rci} = rciReplying({status: [{status: 'error', code: '1', message: ' '}]});
    const failure = await wakeClient(rci, '02:7d:4a:91:c3:54').catch((caught: unknown) => caught);

    expect(failure).toBeInstanceOf(WakeError);
    expect(failure).toMatchObject({failure: 'rejected', reason: null});
  });

  it('rejects when the device sends no answer', async () => {
    const {rci} = rciReplying(undefined);

    await expect(wakeClient(rci, '02:7d:4a:91:c3:54')).rejects.toMatchObject({failure: 'no-reply'});
  });

  it('passes a transport failure through', async () => {
    const query = vi.fn().mockRejectedValue(new Error('offline'));

    await expect(wakeClient({query} as unknown as PluginRciManager, '02:7d:4a:91:c3:54')).rejects.toThrow('offline');
  });
});
