import {readFileSync} from 'node:fs';
import {createTestBackend} from '@mndw/sdk/testing';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {SmartClient} from './smart-client';

const fixture = (name: string): unknown => {
  return JSON.parse(readFileSync(`backend/testdata/wire/${name}.golden.json`, 'utf8'));
};

const response = (body: unknown, status = 200): Response => {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
};

describe('SmartClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses route IDs, query, acknowledgement, and decodes each response', async () => {
    const backend = createTestBackend({
      'snapshot': response(fixture('snapshot')),
      'discover': response({schemaVersion: 1, operationId: 'operation-1'}, 202),
      'refresh': response({schemaVersion: 1, operationId: 'operation-2'}, 202),
      'operation': response((fixture('operation') as unknown[])[1]),
      'device-type': response(fixture('device-type')),
    });
    const client = new SmartClient(backend);

    await client.snapshot();
    await client.discover(true);
    await client.refresh('device-1', true);
    await client.operation('operation-1');
    await client.setDeviceType('device-1', 'sat');

    expect(backend.calls.map((call) => call.id)).toEqual([
      'snapshot',
      'discover',
      'refresh',
      'operation',
      'device-type',
    ]);
    expect(backend.callsOf('fetch')[1]?.options.body).toEqual({acknowledgeWake: true});
    expect(backend.callsOf('fetch')[2]?.options.body).toEqual({deviceId: 'device-1', acknowledgeWake: true});
    expect(backend.callsOf('fetch')[3]?.options.query).toEqual({id: 'operation-1'});
    expect(backend.callsOf('fetch')[4]?.options.body).toEqual({deviceId: 'device-1', deviceType: 'sat'});
  });

  it('decodes plugin error envelopes', async () => {
    const backend = createTestBackend({refresh: response({schemaVersion: 1, error: {code: 'disconnected'}}, 409)});
    const client = new SmartClient(backend);

    await expect(client.refresh('device-1', true)).rejects.toMatchObject({status: 409, code: 'disconnected'});
  });
});
