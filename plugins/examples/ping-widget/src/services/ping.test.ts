import {describe, expect, it, vi} from 'vitest';
import type {BackendClient} from '@mndw/sdk';
import {fetchHosts, fetchStats, updateHosts} from './ping';

function fakeBackend(response: unknown) {
  const callMock = vi.fn().mockResolvedValue(response);

  return {backend: {call: callMock} as unknown as BackendClient, callMock};
}

describe('ping services', () => {
  it('fetchStats returns the data array from the envelope', async () => {
    const {backend, callMock} = fakeBackend({
      success: true,
      data: [{
        ip: '1.1.1.1',
        lastMs: 5,
        avgMs: 5,
        medianMs: 5,
        minMs: 5,
        maxMs: 5,
        lossPercent: 0,
        sampleCount: 1,
        updatedAt: 't',
      }],
    });
    const stats = await fetchStats(backend);

    expect(callMock).toHaveBeenCalledWith('stats', {as: 'json'});
    expect(stats).toHaveLength(1);
    expect(stats[0].ip).toBe('1.1.1.1');
  });

  it('fetchStats rejects a bare-array response', async () => {
    const rows = [{
      ip: '1.1.1.1',
      lastMs: 14.404,
      avgMs: 15.16,
      medianMs: 14.56,
      minMs: 14.4,
      maxMs: 16.53,
      lossPercent: 0,
      sampleCount: 3,
      updatedAt: '2026-08-08T14:33:40Z',
    }];
    const {backend} = fakeBackend(rows);

    await expect(fetchStats(backend)).rejects.toThrow(/invalid envelope/i);
  });

  it('fetchHosts returns [] when data is absent', async () => {
    const {backend} = fakeBackend({success: true});

    expect(await fetchHosts(backend)).toEqual([]);
  });

  it('updateHosts posts the body under the hostsUpdate id', async () => {
    const {backend, callMock} = fakeBackend({success: true, data: [{ip: '2.2.2.2'}]});
    const hosts = await updateHosts(backend, {action: 'add', ip: '2.2.2.2', name: 'x'});

    expect(callMock).toHaveBeenCalledWith('hostsUpdate', {as: 'json', body: {action: 'add', ip: '2.2.2.2', name: 'x'}});
    expect(hosts).toEqual([{ip: '2.2.2.2'}]);
  });

  it('throws the envelope message on success:false', async () => {
    const {backend} = fakeBackend({success: false, message: 'boom'});

    await expect(fetchStats(backend)).rejects.toThrow('boom');
  });

  it('propagates non-ok HTTP failures from backend.call', async () => {
    const callMock = vi.fn().mockRejectedValue(new Error('Request failed with HTTP 502'));
    const backend = {call: callMock} as unknown as BackendClient;

    await expect(fetchStats(backend)).rejects.toThrow(/502/);
  });
});
