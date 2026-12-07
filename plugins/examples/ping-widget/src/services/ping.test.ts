import {describe, expect, it} from 'vitest';
import {type TestBackendReply, createTestBackend} from '@mndw/sdk/testing';
import {fetchHosts, fetchStats, updateHosts} from './ping';

function fakeBackend(response: TestBackendReply) {
  const backend = createTestBackend({stats: response, hosts: response, hostsUpdate: response});

  return {backend};
}

describe('ping services', () => {
  it('fetchStats returns the data array from the envelope', async () => {
    const {backend} = fakeBackend({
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

    expect(backend.calls).toEqual([{kind: 'call', id: 'stats', options: {as: 'json'}}]);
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
    const {backend} = fakeBackend({success: true, data: [{ip: '2.2.2.2'}]});
    const hosts = await updateHosts(backend, {action: 'add', ip: '2.2.2.2', name: 'x'});

    expect(backend.calls).toEqual([
      {kind: 'call', id: 'hostsUpdate', options: {as: 'json', body: {action: 'add', ip: '2.2.2.2', name: 'x'}}},
    ]);
    expect(hosts).toEqual([{ip: '2.2.2.2'}]);
  });

  it('throws the envelope message on success:false', async () => {
    const {backend} = fakeBackend({success: false, message: 'boom'});

    await expect(fetchStats(backend)).rejects.toThrow('boom');
  });

  it('propagates non-ok HTTP failures from backend.call', async () => {
    const backend = createTestBackend({stats: new Response('bad gateway', {status: 502})});

    await expect(fetchStats(backend)).rejects.toThrow(/502/);
  });
});
