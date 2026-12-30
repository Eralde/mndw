// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve as resolvePath} from 'node:path';
import {type Mock, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PaletteTokenMap} from '@mndw/sdk';
import type {PluginCapability} from '@mndw/sdk-internal';
import type {MenuLayoutV1} from '../layout/menu/menu-layout.js';
import iconCreated from '../runtime/fixtures/mgmt/menu-icon-created.json';
import iconList from '../runtime/fixtures/mgmt/menu-icons.json';
import type {PluginListEntry} from '../runtime/plugin-types.js';
import {withPendingUpdate} from '../testing/plugin-update.js';
import {CSRF_HEADERS} from './csrf.js';
import {translateHostMessage} from './locale.service.svelte.js';
import {forgetDaemonLimits, getDaemonLimits, rememberDaemonLimits} from './daemon-limits.js';
import {getUploadLimitLabel} from './upload-limit.js';
import {
  MGMT_REPOSITORY_DAEMON_REFRESH_DEADLINE_MS,
  MGMT_REPOSITORY_REFRESH_TIMEOUT_MS,
  MGMT_REPOSITORY_SETTINGS_TIMEOUT_MS,
  MgmtError,
  type MgmtTimeoutKind,
  classifyMutationFailure,
  createMgmtClient,
  messageForError,
} from './mgmt-client.js';

const backend = {routes: {}};
let locale = 'en';

function friendlyMessage(error: unknown): string {
  const hostT = (key: string, values?: Record<string, unknown>): string => translateHostMessage(key, values, locale);

  return messageForError(error, hostT, () => getUploadLimitLabel(hostT));
}

function entry(name: string, over: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    name,
    version: '1.0.0',
    label: name,
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    backend,
    type: 'widget',
    size: {w: 4, h: 3},
    ...over,
  } as PluginListEntry;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(
    JSON.stringify(body),
    {
      status,
      headers: {'content-type': 'application/json'},
    },
  );
}

const paletteFixture = {
  dark: {
    bg: '#030405',
    surface: '#0d0f10',
    surfaceRaised: '#151719',
    border: '#5d6266',
    textSubtle: '#b9c0c7',
    textMuted: '#d1d9e1',
    text: '#eaf3fb',
    accent: '#016ca5',
    accentHover: '#2b84bf',
    accentContrast: '#ffffff',
    danger: '#c5001b',
    dangerBg: '#ffd2cc',
    success: '#5cb572',
    warning: '#efa831',
  },
  light: {
    bg: '#f7fcfd',
    surface: '#edf2f3',
    surfaceRaised: '#f2f7f8',
    border: '#80878a',
    textSubtle: '#2f353a',
    textMuted: '#1d2328',
    text: '#0c1217',
    accent: '#016ca5',
    accentHover: '#005583',
    accentContrast: '#ffffff',
    danger: '#c5001b',
    dangerBg: '#ffe9e6',
    success: '#137738',
    warning: '#b37900',
  },
} as PaletteTokenMap;

let fetchImpl: Mock<typeof globalThis.fetch>;

beforeEach(() => {
  fetchImpl = vi.fn<typeof globalThis.fetch>();
  locale = 'en';

  forgetDaemonLimits();
});

describe('mgmt-client', () => {
  it('listPlugins GETs /api/mgmt/list and returns .plugins', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {plugins: [entry('a'), entry('b')]}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    const result = await client.listPlugins();

    expect(fetchImpl).toHaveBeenCalledWith('/api/mgmt/list', expect.objectContaining({method: 'GET'}));
    expect(result.map((p) => p.name)).toEqual(['a', 'b']);
  });

  it('listPluginsWithRefused reads the list once and returns the plugins with the refused ones', async () => {
    const refused = {
      name: 'old',
      source: 'upload',
      approval: 'approved',
      reason: {code: 'invalid', detail: 'manifest contains unknown field "Method"'},
    };

    fetchImpl.mockResolvedValue(jsonResponse(200, {plugins: [entry('a')], refused: [refused]}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);
    const result = await client.listPluginsWithRefused();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.plugins.map((p) => p.name)).toEqual(['a']);
    expect(result.refused).toEqual([refused]);
  });

  it('listPluginsWithRefused still returns the plugins when the refused part does not decode', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {plugins: [entry('a')], refused: {not: 'a list'}}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);
    const result = await client.listPluginsWithRefused();

    expect(result.plugins.map((p) => p.name)).toEqual(['a']);
    expect(result.refused).toEqual([]);
  });

  it('listPluginsWithRefused finds no refused plugin in a list without the key', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {plugins: [entry('a')]}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.listPluginsWithRefused()).resolves.toMatchObject({refused: []});
  });

  it('validates getRuntime responses', async () => {
    const runtime = {
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 2,
      maxSupervisedServices: 4,
      currentExec: 1,
      reservedServices: 1,
      supportedServiceProtocols: [1, 2],
      maxUploadBytes: 5 * 1024 * 1024,
      opkgTimeoutMs: 90_000,
      backendTarget: 'mipsel',
    };

    fetchImpl.mockResolvedValue(jsonResponse(200, runtime));

    await expect(createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch).getRuntime()).resolves.toEqual(
      runtime,
    );
  });

  it.each([
    {maxConcurrentExecTotal: 8},
    {
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 2,
      maxSupervisedServices: 4,
      currentExec: 1,
      reservedServices: 1,
      supportedServiceProtocols: [1, '2'],
      maxUploadBytes: 1,
      opkgTimeoutMs: 1,
    },
    {
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 2,
      maxSupervisedServices: 4,
      currentExec: 1,
      reservedServices: 1,
      supportedServiceProtocols: [1],
      maxUploadBytes: 0,
    },
    {
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 2,
      maxSupervisedServices: 4,
      currentExec: 1,
      reservedServices: 1,
      supportedServiceProtocols: [1],
      backendTarget: '',
    },
  ])('rejects malformed getRuntime response %j', async (runtime) => {
    fetchImpl.mockResolvedValue(jsonResponse(200, runtime));

    await expect(createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch).getRuntime()).rejects
      .toMatchObject({name: 'MgmtError', code: 'UNKNOWN', message: 'Malformed response'});
  });

  it('still returns the capacity of a daemon that does not report the upload limit and opkg timeout', async () => {
    const runtime = {
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 2,
      maxSupervisedServices: 4,
      currentExec: 1,
      reservedServices: 1,
      supportedServiceProtocols: [1],
    };

    fetchImpl.mockResolvedValue(jsonResponse(200, runtime));

    await expect(createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch).getRuntime()).resolves.toEqual(
      runtime,
    );
    expect(getDaemonLimits()).toBeUndefined();
  });

  it('waits for an install as long as the daemon lets opkg run, plus a margin, once it knows', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    try {
      fetchImpl.mockResolvedValue(jsonResponse(200, entry('p')));

      const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

      await client.approvePlugin('p');

      expect(timeout).toHaveBeenLastCalledWith(240_000);

      fetchImpl.mockResolvedValueOnce(jsonResponse(
        200,
        {
          maxConcurrentExecTotal: 8,
          maxConcurrentExecPerPlugin: 2,
          maxSupervisedServices: 4,
          currentExec: 0,
          reservedServices: 0,
          supportedServiceProtocols: [1],
          maxUploadBytes: 5 * 1024 * 1024,
          opkgTimeoutMs: 90_000,
        },
      ));
      await client.getRuntime();
      fetchImpl.mockResolvedValue(jsonResponse(200, entry('p')));
      await client.approvePlugin('p');

      expect(timeout).toHaveBeenLastCalledWith(150_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('rejects malformed list responses instead of returning a cast payload', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {plugins: [{}]}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.listPlugins()).rejects.toThrow();
  });

  it('uploadPlugin POSTs the raw zip body and discriminates 201 installed', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(201, entry('fresh')));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);
    const file = new File([new Uint8Array([1, 2, 3])], 'p.zip', {type: 'application/zip'});

    const result = await client.uploadPlugin(file);

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/upload');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/zip');
    expect(init?.body).toBe(file);
    expect(result).toEqual({status: 'installed', entry: expect.objectContaining({name: 'fresh'})});
  });

  it('uploadPlugin discriminates 202 pending', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(
      202,
      entry(
        'pend',
        {
          approval: 'pending',
          enabled: false,
        },
      ),
    ));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);
    const file = new File([new Uint8Array([1])], 'p.zip');

    const result = await client.uploadPlugin(file);

    expect(result.status).toBe('pending');
  });

  it('rejects malformed upload entry responses', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(201, {notAnEntry: true}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.uploadPlugin(new File([new Uint8Array([1])], 'p.zip'))).rejects.toThrow();
  });

  it('approvePlugin POSTs {name} and returns the entry', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, entry('x')));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    const result = await client.approvePlugin('x');

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/approve');
    expect(init?.method).toBe('POST');
    expect(typeof init?.body).toBe('string');
    expect(JSON.parse(init?.body as string)).toEqual({name: 'x'});
    expect(result.name).toBe('x');
  });

  it('rejects malformed mutation entry responses', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {notAnEntry: true}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.approvePlugin('x')).rejects.toThrow();
  });

  it('setPluginCapability POSTs the capability mutation with CSRF and timeout', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(
      200,
      entry(
        'x',
        {
          capabilities: ['persistent-rci-session:write'],
          capabilityGrants: {'persistent-rci-session:write': true},
        },
      ),
    ));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);
    const capability: PluginCapability = 'persistent-rci-session:write';
    const result = await client.setPluginCapability('x', capability, true);
    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/capability');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('X-Mndw-Csrf')).toBe('1');
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(init?.body as string)).toEqual({
      name: 'x',
      capability: 'persistent-rci-session:write',
      enabled: true,
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(result.capabilityGrants?.['persistent-rci-session:write']).toBe(true);
  });

  it('rejects malformed capability mutation responses', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {notAnEntry: true}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.setPluginCapability('x', 'persistent-rci-session:write', true)).rejects.toThrow();
  });

  it('denyPlugin resolves void on {ok:true}', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: true}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.denyPlugin('x')).resolves.toBeUndefined();
  });

  it('deletePlugin POSTs {name} by default and reports the data was removed', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: true, cleanup: 'done', dataKept: false}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    const result = await client.deletePlugin('x');

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/delete');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({name: 'x'});
    expect(result).toEqual({cleanup: 'done', dataKept: false, packages: [], historyKept: false});

    // An older daemon answers {ok:true} and never removes the data.
    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: true}));

    expect(await client.deletePlugin('x')).toEqual({cleanup: 'none', dataKept: true, packages: [], historyKept: false});
  });

  it('deletePlugin sends data and package choices and decodes package results', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(
      200,
      {
        ok: true,
        dataKept: true,
        cleanup: 'kept',
        packages: [{name: 'curl', status: 'removed'}, {name: 'jq', status: 'refused'}],
      },
    ));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    const result = await client.deletePlugin(
      'x',
      {
        deleteData: false,
        deletePackages: true,
        packages: ['curl', 'jq'],
      },
    );

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/delete');
    expect(JSON.parse(init?.body as string)).toEqual({
      name: 'x',
      keepData: true,
      deletePackages: true,
      packages: ['curl', 'jq'],
    });
    expect(result).toEqual({
      cleanup: 'kept',
      dataKept: true,
      packages: [{name: 'curl', status: 'removed'}, {name: 'jq', status: 'refused'}],
      historyKept: false,
    });
  });

  it('deletePlugin sends the history choice and reports history the device still holds', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: true, cleanup: 'none', dataKept: false, historyKept: true}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    const result = await client.deletePlugin('x', {deleteHistory: false});

    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toMatchObject({name: 'x', deleteHistory: false});
    expect(result.historyKept).toBe(true);
  });

  it('getHistoryStorage decodes the limit and the usage rows and refuses a malformed answer', async () => {
    const answer = {
      limitBytes: 16777216,
      usedBytes: 2097152,
      anchored: true,
      down: false,
      full: false,
      dropped: {samples: 0, keys: 0, events: 0, unplaced: 0},
      plugins: [{pluginId: 'ping', usedBytes: 1024, hasHistory: true, dropped: {samples: 0}}, {pluginId: 'pong',
        usedBytes: 0}],
    };
    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    fetchImpl.mockResolvedValue(jsonResponse(200, answer));

    await expect(client.getHistoryStorage()).resolves.toEqual({
      limitBytes: 16777216,
      usedBytes: 2097152,
      down: false,
      full: false,
      plugins: [{pluginId: 'ping', usedBytes: 1024}, {pluginId: 'pong', usedBytes: 0}],
    });
    expect(fetchImpl.mock.calls[0][0]).toBe('/api/mgmt/history');

    fetchImpl.mockResolvedValue(jsonResponse(200, {...answer, plugins: [{pluginId: 'ping'}]}));

    await expect(client.getHistoryStorage()).rejects.toThrow();
  });

  it('setHistoryLimit PUTs the limit in bytes', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {limitBytes: 33554432}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.setHistoryLimit(33554432);

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/history');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(init?.body as string)).toEqual({limitBytes: 33554432});
  });

  it('deletePluginHistory DELETEs the plugin id and says whether the history is still queued', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: true, historyKept: true}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.deletePluginHistory('a/b')).resolves.toEqual({historyKept: true});

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/history/a%2Fb');
    expect(init?.method).toBe('DELETE');

    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: true, historyKept: false}));

    await expect(client.deletePluginHistory('a')).resolves.toEqual({historyKept: false});
  });

  it('getDeletePackages reads the daemon candidate list', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {packages: ['curl', 'jq']}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.getDeletePackages('x/y')).resolves.toEqual(['curl', 'jq']);

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/delete-packages/x%2Fy');
    expect(init?.method).toBe('GET');
  });

  it('deletePlugin rejects a malformed answer', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: false}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.deletePlugin('x')).rejects.toThrow();
  });

  it('deletePlugin rejects an unknown cleanup status', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {ok: true, cleanup: 'unknown'}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.deletePlugin('x')).rejects.toThrow();
  });

  it('throws a typed MgmtError from the daemon envelope', async () => {
    fetchImpl.mockResolvedValue(
      jsonResponse(
        400,
        {
          error: {
            code: 'MANIFEST_INVALID',
            message: 'bad',
            detail: 'name required',
          },
        },
      ),
    );

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.uploadPlugin(new File([new Uint8Array([1])], 'p.zip'))).rejects.toMatchObject({
      code: 'MANIFEST_INVALID',
      detail: 'name required',
    });
  });

  it('falls back to a friendly message for an empty non-JSON error response', async () => {
    fetchImpl.mockResolvedValue(new Response('', {status: 500}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.listPlugins()).rejects.toSatisfy(
      (error: unknown) => friendlyMessage(error) === 'An unexpected error occurred.',
    );
  });

  it('getDeviceHardware GETs the protected endpoint and decodes hardware', async () => {
    const hardware = {
      list: [{
        id: 'WAN',
        label: '0',
        index: 0,
        type: 'ethernet',
        group: 'WAN',
        color: 'blue',
        interfaceId: 'GigabitEthernet1/0',
        isReversed: true,
        isCombo: true,
        isComboInverted: false,
      }],
      layout: [['0']],
      hasPortStats: false,
    };

    fetchImpl.mockResolvedValue(jsonResponse(200, {switchports: hardware, usbPortCount: 1}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.getDeviceHardware()).resolves.toEqual({switchports: hardware, usbPortCount: 1});
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/mgmt/device-hardware',
      expect.objectContaining({method: 'GET', signal: expect.any(AbortSignal)}),
    );
  });

  it.each([
    ['non-2xx', jsonResponse(502, {error: {code: 'BAD_GATEWAY'}})],
    ['malformed 200', jsonResponse(200, {switchports: {}})],
    ['timeout', new DOMException('timed out', 'TimeoutError')],
  ])('getDeviceHardware returns fresh empty hardware on %s', async (_name, failure) => {
    if (failure instanceof Response) {
      fetchImpl.mockResolvedValue(failure);
    } else {
      fetchImpl.mockRejectedValue(failure);
    }

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    const first = await client.getDeviceHardware();
    const second = await client.getDeviceHardware();

    expect(first).toEqual({
      switchports: {list: [], layout: [], hasPortStats: false},
      usbPortCount: 0,
    });
    expect(second.switchports.list).not.toBe(first.switchports.list);
    expect(second.switchports.layout).not.toBe(first.switchports.layout);
  });

  it('names no number for a too-large upload before the daemon has reported its limit', () => {
    expect(friendlyMessage(new MgmtError('x', 'UPLOAD_TOO_LARGE'))).toBe(
      'The plugin exceeds the configured upload limit.',
    );
  });

  it('messageForError maps known codes and includes MANIFEST_INVALID detail', () => {
    rememberDaemonLimits({maxUploadBytes: 10 * 1024 * 1024, opkgTimeoutMs: 180_000});

    try {
      locale = 'en';

      expect(friendlyMessage(new MgmtError('x', 'UPLOAD_TOO_LARGE'))).toBe(
        'The plugin exceeds the 10 MiB upload limit.',
      );
      expect(friendlyMessage(new MgmtError('x', 'RCI_SOCKET_START_FAILED'))).toBe(
        'Background device access could not start. Try again.',
      );

      locale = 'ru';

      expect(friendlyMessage(new MgmtError('x', 'UPLOAD_TOO_LARGE'))).toBe('Плагин превышает лимит загрузки 10 МБ.');
      expect(friendlyMessage(new MgmtError('x', 'RCI_SOCKET_START_FAILED'))).toBe(
        'Не удалось запустить фоновый доступ к устройству. Повторите попытку.',
      );

      locale = 'en';
    } finally {
      locale = 'en';
    }

    expect(friendlyMessage(new MgmtError('x', 'MANIFEST_INVALID', 'route reserved'))).toContain('route reserved');
    expect(friendlyMessage(new MgmtError('x', 'CONTROLLER_SESSION_UNAVAILABLE'))).toContain('Controller token session');
    expect(friendlyMessage(new Error('boom'))).toBe('boom');
  });

  it('messageForError interpolates the BACKEND_ARCH_MISMATCH detail into the sentence', () => {
    const detail = 'backend/svc: built for aarch64, device is mipsel';

    try {
      locale = 'en';

      expect(friendlyMessage(new MgmtError('x', 'BACKEND_ARCH_MISMATCH', detail))).toBe(
        `The plugin backend is built for a different architecture (${detail}). Rebuild the plugin with mndw zip --target.`,
      );
      expect(friendlyMessage(new MgmtError('x', 'BACKEND_ARCH_MISMATCH'))).toBe(
        'The plugin backend is built for a different architecture. Rebuild the plugin with mndw zip --target.',
      );

      locale = 'ru';

      expect(friendlyMessage(new MgmtError('x', 'BACKEND_ARCH_MISMATCH', detail))).toBe(
        `Серверная часть плагина собрана для другой архитектуры (${detail}). Пересоберите плагин командой mndw zip --target.`,
      );
    } finally {
      locale = 'en';
    }
  });

  it('coerces non-string envelope fields instead of trusting the JSON cast', async () => {
    fetchImpl.mockResolvedValue(
      new Response(
        JSON.stringify({error: {code: 42, message: 42, detail: 42}}),
        {
          status: 500,
          statusText: 'Internal Server Error',
          headers: {'content-type': 'application/json'},
        },
      ),
    );

    const error = await createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch)
      .listPlugins()
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(MgmtError);
    expect((error as MgmtError).code).toBe('UNKNOWN');
    expect((error as MgmtError).message).toBe('Internal Server Error');
  });

  it('classifies maintenance rejection using the decoded string code', async () => {
    fetchImpl.mockResolvedValue(
      new Response(
        JSON.stringify({error: {code: 'BACKEND_MAINTENANCE', message: 'updating'}}),
        {
          status: 503,
          statusText: 'Service Unavailable',
          headers: {'content-type': 'application/json'},
        },
      ),
    );

    const error = await createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch)
      .listPlugins()
      .catch((cause: unknown) => cause);

    expect(classifyMutationFailure(error)).toBe('rejected-maintenance');
  });

  it('does not classify a non-string maintenance code as maintenance rejection', () => {
    expect(classifyMutationFailure(new MgmtError('x', 'UNKNOWN', 42))).toBe('error');
  });

  it('omits a non-string MANIFEST_INVALID detail instead of interpolating it', () => {
    expect(friendlyMessage(new MgmtError('x', 'MANIFEST_INVALID', {a: 1}))).not.toContain('[object Object]');
  });
});

describe('mgmt-client palette', () => {
  it('getPalette GETs the palette endpoint and unwraps palette', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {palette: paletteFixture}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    expect(await client.getPalette()).toEqual(paletteFixture);
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/mgmt/palette',
      expect.objectContaining({method: 'GET', cache: 'no-store', signal: expect.any(AbortSignal)}),
    );
  });

  it('getPalette returns null when no override exists', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {palette: null}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.getPalette()).resolves.toBeNull();
  });

  it.each([null, 42, 'palette', [], {}, {other: paletteFixture}])(
    'rejects malformed GET response %p with MgmtError',
    async (body) => {
      fetchImpl.mockResolvedValue(jsonResponse(200, body));

      const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

      await expect(client.getPalette()).rejects.toBeInstanceOf(MgmtError);
    },
  );

  it('rejects a non-JSON successful GET with MgmtError', async () => {
    fetchImpl.mockResolvedValue(new Response('<!doctype html>', {status: 200}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.getPalette()).rejects.toBeInstanceOf(MgmtError);
  });

  it('putPalette sends bare JSON and accepts only 204', async () => {
    fetchImpl.mockResolvedValue(new Response(null, {status: 204}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.putPalette(paletteFixture);

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/palette');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(init?.body as string)).toEqual(paletteFixture);
  });

  it.each([200, 201, 202])('rejects PUT status %d as a protocol error', async (status) => {
    fetchImpl.mockResolvedValue(new Response(null, {status}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.putPalette(paletteFixture)).rejects.toMatchObject({code: 'UNKNOWN'});
  });

  it('deletePalette accepts only 204', async () => {
    fetchImpl.mockResolvedValue(new Response(null, {status: 204}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.deletePalette();
  });

  it.each([200, 201, 202])('rejects DELETE status %d as a protocol error', async (status) => {
    fetchImpl.mockResolvedValue(new Response(null, {status}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.deletePalette()).rejects.toMatchObject({code: 'UNKNOWN'});
  });
});

describe('mgmt-client menu', () => {
  const layout: MenuLayoutV1 = {
    version: 1,
    items: [{kind: 'item', id: 'host:dashboard'}, {kind: 'separator', id: 's-default'}],
  };

  it('getMenu GETs the menu endpoint without caching and unwraps the layout', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {menu: layout}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    expect(await client.getMenu()).toEqual(layout);
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/mgmt/menu',
      expect.objectContaining({method: 'GET', cache: 'no-store', signal: expect.any(AbortSignal)}),
    );
  });

  it('getMenu returns null when no layout is stored', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {menu: null}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.getMenu()).resolves.toBeNull();
  });

  it.each([
    null,
    [],
    {},
    {other: layout},
    {menu: {version: 2, items: []}},
    {menu: {version: 1, items: [{kind: 'item', id: 'host:settings'}]}},
  ])('rejects the GET response %j with MgmtError', async (body) => {
    fetchImpl.mockResolvedValue(jsonResponse(200, body));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.getMenu()).rejects.toBeInstanceOf(MgmtError);
  });

  it('putMenu sends the layout with the CSRF header and accepts only 204', async () => {
    fetchImpl.mockResolvedValue(new Response(null, {status: 204}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.putMenu(layout);

    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/menu');
    expect(init?.method).toBe('PUT');
    expect(init?.keepalive).toBeUndefined();
    expect(JSON.parse(init?.body as string)).toEqual(layout);
    expect(init?.headers).toMatchObject({'Content-Type': 'application/json', ...CSRF_HEADERS});
  });

  it('putMenu and deleteMenu can outlive the page', async () => {
    fetchImpl.mockResolvedValue(new Response(null, {status: 204}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.putMenu(layout, {keepalive: true});
    await client.deleteMenu({keepalive: true});

    expect(fetchImpl.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, true]);
  });

  it.each([400, 413])('rejects PUT status %d with the daemon error', async (status) => {
    fetchImpl.mockResolvedValue(jsonResponse(status, {error: {code: 'BAD_REQUEST', message: 'refused'}}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.putMenu(layout)).rejects.toMatchObject({status});
  });

  it('deleteMenu sends DELETE and accepts only 204', async () => {
    fetchImpl.mockResolvedValueOnce(new Response(null, {status: 204}));
    fetchImpl.mockResolvedValueOnce(new Response(null, {status: 200}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.deleteMenu();

    expect(fetchImpl.mock.calls[0][0]).toBe('/api/mgmt/menu');
    expect(fetchImpl.mock.calls[0][1]?.method).toBe('DELETE');
    await expect(client.deleteMenu()).rejects.toMatchObject({code: 'UNKNOWN'});
  });
});

// The icon goldens are the daemon's own answers. Its JSON escapes < and > as \u003c and \u003e, so the tests compare
// decoded values, never the text.
describe('mgmt-client menu icons', () => {
  it('getMenuIcons GETs the icon list without caching and decodes the golden answer losslessly', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, iconList));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    expect(await client.getMenuIcons()).toEqual(iconList.icons);
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/mgmt/menu/icons',
      expect.objectContaining({method: 'GET', cache: 'no-store', signal: expect.any(AbortSignal)}),
    );
  });

  it.each([
    {},
    {icons: null},
    {icons: [{id: 'XYZ', name: 'router', svg: '<svg/>'}]},
    {icons: [{...iconCreated.icon, extra: true}]},
  ])('rejects the icon list %j with MgmtError', async (body) => {
    fetchImpl.mockResolvedValue(jsonResponse(200, body));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.getMenuIcons()).rejects.toBeInstanceOf(MgmtError);
  });

  it.each([[201, true], [200, false]])(
    'uploadMenuIcon POSTs name and SVG with the CSRF header; %d means created: %s',
    async (status, created) => {
      fetchImpl.mockResolvedValue(jsonResponse(status, iconCreated));

      const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

      expect(await client.uploadMenuIcon('router', '<svg/>')).toEqual({icon: iconCreated.icon, created});

      const [url, init] = fetchImpl.mock.calls[0];

      expect(url).toBe('/api/mgmt/menu/icons');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(init?.body as string)).toEqual({name: 'router', svg: '<svg/>'});
      expect(init?.headers).toMatchObject({'Content-Type': 'application/json', ...CSRF_HEADERS});
    },
  );

  it('uploadMenuIcon rejects a refusal with the device message', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(400, {error: {code: 'BAD_REQUEST', message: 'not-xml: bad'}}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await expect(client.uploadMenuIcon('router', '<svg')).rejects.toMatchObject({status: 400, message: 'not-xml: bad'});
  });

  it('deleteMenuIcon sends DELETE to the icon and accepts only 204', async () => {
    fetchImpl.mockResolvedValueOnce(new Response(null, {status: 204}));
    fetchImpl.mockResolvedValueOnce(new Response(null, {status: 200}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.deleteMenuIcon('409e07ee29bf');

    expect(fetchImpl.mock.calls[0][0]).toBe('/api/mgmt/menu/icons/409e07ee29bf');
    expect(fetchImpl.mock.calls[0][1]?.method).toBe('DELETE');
    await expect(client.deleteMenuIcon('409e07ee29bf')).rejects.toMatchObject({code: 'UNKNOWN'});
  });
});

describe('mgmt-client timeouts', () => {
  it.each(
    [
      [
        'listPlugins',
        (client: ReturnType<typeof createMgmtClient>) => client.listPlugins(),
        {plugins: [entry('p')]},
        'read',
      ],
      [
        'deletePlugin',
        (client: ReturnType<typeof createMgmtClient>) => client.deletePlugin('p'),
        {ok: true},
        'delete',
      ],
      [
        'deletePlugin with packages',
        (client: ReturnType<typeof createMgmtClient>) =>
          client.deletePlugin('p', {deleteData: true, deletePackages: true, packages: ['curl']}),
        {ok: true},
        'install',
      ],
      [
        'enablePlugin',
        (client: ReturnType<typeof createMgmtClient>) => client.enablePlugin('p'),
        entry('p'),
        'mutation',
      ],
      [
        'restartPlugin',
        (client: ReturnType<typeof createMgmtClient>) => client.restartPlugin('p'),
        {ok: true},
        'mutation',
      ],
      [
        'approvePlugin',
        (client: ReturnType<typeof createMgmtClient>) => client.approvePlugin('p'),
        entry('p'),
        'install',
      ],
    ] as const,
  )('selects the %s timeout tier', async (_method, invoke, response, expectedKind) => {
    fetchImpl.mockResolvedValue(jsonResponse(200, response));

    const kinds: MgmtTimeoutKind[] = [];
    const client = createMgmtClient(
      fetchImpl as unknown as typeof globalThis.fetch,
      (kind) => {
        kinds.push(kind);

        return new AbortController().signal;
      },
    );

    await invoke(client);

    expect(kinds).toEqual([expectedKind]);
  });

  it('leaves upload unbounded without a timeout signal', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(201, entry('fresh')));

    const makeSignal = vi.fn<(kind: MgmtTimeoutKind) => AbortSignal>();
    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch, makeSignal);

    await client.uploadPlugin(new File([new Uint8Array([1])], 'p.zip'));

    expect(makeSignal).not.toHaveBeenCalled();
  });

  it('passes an abort signal on regular requests but not upload', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {palette: null}));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.getPalette();

    expect(fetchImpl.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);

    fetchImpl.mockReset().mockResolvedValue(jsonResponse(201, entry('fresh')));
    await client.uploadPlugin(new File([new Uint8Array([1])], 'p.zip'));

    expect(fetchImpl.mock.calls[0][1]?.signal).toBeUndefined();
  });

  it('maps TimeoutError to device response copy', () => {
    expect(friendlyMessage(new DOMException('signal timed out', 'TimeoutError'))).toBe(
      'The device did not respond.',
    );
  });

  it('classifies transport ambiguity, maintenance rejection, and hard errors', () => {
    expect(classifyMutationFailure(new DOMException('timed out', 'TimeoutError'))).toBe('ambiguous');
    expect(classifyMutationFailure(new TypeError('network error'))).toBe('ambiguous');
    expect(classifyMutationFailure(new MgmtError('busy', 'BACKEND_MAINTENANCE'))).toBe('rejected-maintenance');
    expect(classifyMutationFailure(new MgmtError('nope', 'CONFLICT'))).toBe('error');
  });
});

describe('mgmt-client plugin update', () => {
  const digest = 'c'.repeat(64);
  const staged = (): PluginListEntry => withPendingUpdate(entry('x'), {digest});

  beforeEach(() => {
    fetchImpl.mockResolvedValue(jsonResponse(202, staged()));
  });

  it('reports a 202 carrying a staged update as an update, not a first-install approval', async () => {
    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);
    const result = await client.uploadPlugin(new File([new Uint8Array([1])], 'p.zip'));

    expect(result.status).toBe('update');
    expect(result.entry.pendingUpdate?.digest).toBe(digest);
  });

  it('sends the digest of the decided update with approve and deny', async () => {
    fetchImpl.mockImplementation(() => Promise.resolve(jsonResponse(200, entry('x'))));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.approvePlugin('x', digest);
    await client.denyPlugin('x', digest);

    expect(fetchImpl.mock.calls.map(([url, init]) => [url, JSON.parse(init?.body as string) as unknown])).toEqual([
      ['/api/mgmt/approve', {name: 'x', update: digest}],
      ['/api/mgmt/deny', {name: 'x', update: digest}],
    ]);
  });

  it('sends the digest of a pending first install with approve and deny', async () => {
    const installDigest = 'a'.repeat(64);

    fetchImpl.mockImplementation(() => Promise.resolve(jsonResponse(200, entry('fresh'))));

    const client = createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch);

    await client.approvePlugin('fresh', undefined, installDigest);
    await client.denyPlugin('fresh', undefined, installDigest);

    expect(fetchImpl.mock.calls.map(([url, init]) => [url, JSON.parse(init?.body as string) as unknown])).toEqual([
      ['/api/mgmt/approve', {name: 'fresh', install: installDigest}],
      ['/api/mgmt/deny', {name: 'fresh', install: installDigest}],
    ]);
  });

  it('tells a full device from a failed upload', () => {
    const error = new MgmtError('no space', 'STORAGE_FULL', undefined, 507);

    expect(friendlyMessage(error)).toBe('There is not enough free space on the device to unpack the plugin.');
  });
});

describe('mgmt-client repository', () => {
  const readFixture = (name: string): unknown =>
    JSON.parse(readFileSync(resolvePath(process.cwd(), 'src/runtime/fixtures/mgmt', name), 'utf8')) as unknown;
  const newClient = (makeSignal?: (kind: MgmtTimeoutKind) => AbortSignal): ReturnType<typeof createMgmtClient> =>
    createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch, makeSignal);

  it('refreshes with a body-less POST on its own longer timeout tier and decodes the status', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, readFixture('repository-status.json')));

    const kinds: MgmtTimeoutKind[] = [];
    const status = await newClient((kind) => {
      kinds.push(kind);

      return new AbortController().signal;
    }).refreshRepository();
    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/repository/refresh');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
    expect(kinds).toEqual(['repository-refresh']);
    expect(status.result).toBe('ok');
  });

  it('reads the setting and the last result with a GET that never fetches', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, readFixture('repository-status-stale.json')));

    const kinds: MgmtTimeoutKind[] = [];
    const status = await newClient((kind) => {
      kinds.push(kind);

      return new AbortController().signal;
    }).getRepository();

    expect(fetchImpl).toHaveBeenCalledWith('/api/mgmt/repository', expect.objectContaining({method: 'GET'}));
    expect(kinds).toEqual(['read']);
    expect(status).toMatchObject({stale: true, result: 'unreachable'});

    fetchImpl.mockResolvedValue(jsonResponse(200, {address: 5}));

    await expect(newClient().getRepository()).rejects.toMatchObject({code: 'UNKNOWN'});
  });

  it('waits for the daemon at least as long as a refresh can run when it saves the setting', async () => {
    expect(MGMT_REPOSITORY_SETTINGS_TIMEOUT_MS).toBeGreaterThanOrEqual(MGMT_REPOSITORY_DAEMON_REFRESH_DEADLINE_MS);
    expect(MGMT_REPOSITORY_REFRESH_TIMEOUT_MS).toBeGreaterThan(MGMT_REPOSITORY_DAEMON_REFRESH_DEADLINE_MS);

    fetchImpl.mockResolvedValue(jsonResponse(200, readFixture('repository-status-never.json')));

    const kinds: MgmtTimeoutKind[] = [];
    const status = await newClient((kind) => {
      kinds.push(kind);

      return new AbortController().signal;
    }).setRepositorySettings({address: 'https://mirror.example.org/plugins/', publicKey: 'RWR68sNd'});
    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/repository/settings');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({
      address: 'https://mirror.example.org/plugins/',
      publicKey: 'RWR68sNd',
    });
    expect(kinds).toEqual(['repository-settings']);
    expect(status.result).toBe('never');
  });

  it('sends an address alone without a publicKey field', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, readFixture('repository-status-never.json')));

    await newClient().setRepositorySettings({address: 'https://mirror.example.org/plugins/'});

    const [url, init] = fetchImpl.mock.calls[0];
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;

    expect(url).toBe('/api/mgmt/repository/settings');
    expect(init?.method).toBe('POST');
    expect(body).toEqual({address: 'https://mirror.example.org/plugins/'});
    expect(body).not.toHaveProperty('publicKey');
  });

  it('sends only useDefault to go back to the default, and keeps the field named by a BAD_REQUEST', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, readFixture('repository-status.json')));

    await newClient().setRepositorySettings({useDefault: true});

    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toEqual({useDefault: true});

    fetchImpl.mockResolvedValue(jsonResponse(400, {error: {code: 'BAD_REQUEST', message: 'bad', detail: 'publicKey'}}));

    await expect(newClient().setRepositorySettings({address: 'x', publicKey: 'y'})).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      detail: 'publicKey',
    });
  });

  it('reads the stored catalog with a GET and refuses a body it cannot decode', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, readFixture('repository-catalog-empty.json')));

    await expect(newClient().getRepositoryCatalog()).resolves.toMatchObject({result: 'never', plugins: []});
    expect(fetchImpl).toHaveBeenCalledWith('/api/mgmt/repository/catalog', expect.objectContaining({method: 'GET'}));

    fetchImpl.mockResolvedValue(jsonResponse(200, {plugins: 'none'}));

    await expect(newClient().getRepositoryCatalog()).rejects.toMatchObject({code: 'UNKNOWN'});

    fetchImpl.mockResolvedValue(
      jsonResponse(200, {...readFixture('repository-catalog-empty.json') as object, checkedAt: 'soon'}),
    );

    await expect(newClient().getRepositoryCatalog()).rejects.toMatchObject({code: 'UNKNOWN'});
  });

  it.each(
    [
      [201, entry('fresh'), 'installed'],
      [202, entry('fresh', {approval: 'pending', enabled: false}), 'pending'],
      [202, withPendingUpdate(entry('fresh')), 'update'],
    ] as const,
  )('installs with a JSON POST and answers like an upload does: %s is %s', async (status, body, expected) => {
    fetchImpl.mockResolvedValue(jsonResponse(status, body));

    const makeSignal = vi.fn<(kind: MgmtTimeoutKind) => AbortSignal>();
    const result = await newClient(makeSignal).installFromRepository('fresh', '1.2.3');
    const [url, init] = fetchImpl.mock.calls[0];

    expect(url).toBe('/api/mgmt/repository/install');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({name: 'fresh', version: '1.2.3'});
    expect(makeSignal).not.toHaveBeenCalled();
    expect(result.status).toBe(expected);
  });

  it.each([
    ['REPOSITORY_NOT_CONFIGURED', 'No plugin repository is set up on this device.'],
    ['REPOSITORY_UNAVAILABLE', 'The device has no verified plugin catalog yet. Check the catalog again.'],
    ['REPOSITORY_VERSION_NOT_FOUND', 'This plugin version is no longer offered. Check the catalog again.'],
    ['REPOSITORY_INCOMPATIBLE', 'This plugin cannot be installed on this device.'],
    ['REPOSITORY_DOWNLOAD_FAILED', 'The plugin could not be downloaded. Check the connection and try again.'],
    [
      'REPOSITORY_ARCHIVE_MISMATCH',
      'The downloaded plugin does not match the signed catalog, so it was not installed.',
    ],
  ])('shows a plain message for the install error %s', async (code, message) => {
    fetchImpl.mockResolvedValue(jsonResponse(502, {error: {code, message: 'daemon wording'}}));

    await expect(newClient().installFromRepository('fresh', '1.2.3')).rejects.toSatisfy(
      (error: unknown) => friendlyMessage(error) === message,
    );
  });
});

describe('mgmt-client plugin storage', () => {
  const newClient = (makeSignal?: (kind: MgmtTimeoutKind) => AbortSignal) =>
    createMgmtClient(fetchImpl as unknown as typeof globalThis.fetch, makeSignal);
  const lastBody = (): string => (fetchImpl.mock.calls[0]?.[1] as {body: string}).body;

  it('reads the status without caching', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {filled: true}));

    await expect(newClient().getPluginStorageStatus()).resolves.toEqual({filled: true});
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/mgmt/plugin-storage',
      expect.objectContaining({method: 'GET', cache: 'no-store'}),
    );
  });

  it('sends an import body that keeps a key named __proto__', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {imported: ['a'], skipped: [{name: 'b', reason: 'quota'}]}));

    const result = await newClient().importPluginStorage(new Map([['a', new Map([['__proto__', 'v'], ['k', 'w']])]]));

    expect(result).toEqual({imported: ['a'], skipped: [{name: 'b', reason: 'quota'}]});
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/api/mgmt/plugin-storage/import');
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({method: 'POST'});
    expect(Object.keys((JSON.parse(lastBody()) as {plugins: {a: object}}).plugins.a)).toEqual(['__proto__', 'k']);
  });

  it('reads one plugin by its encoded name into a map', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, {id: 'f1', entries: {k: 'v'}}));

    await expect(newClient().readPluginStorage('a/b')).resolves.toEqual({id: 'f1', entries: new Map([['k', 'v']])});
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/api/mgmt/plugin-storage/a%2Fb');
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({method: 'GET', cache: 'no-store'});
  });

  it('patches with the id and the operations, and asks for keepalive only when told to', async () => {
    fetchImpl.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, {id: 'f1', rejected: [{key: 'k', reason: 'quota'}]}))
    );

    const client = newClient();
    const operations = [{key: 'k', value: 'v'}, {key: 'gone', delete: true as const}];

    await expect(client.patchPluginStorage('a', 'f0', operations)).resolves.toEqual({
      id: 'f1',
      rejected: [{key: 'k', reason: 'quota'}],
    });
    await client.patchPluginStorage('a', 'f0', operations, {keepalive: true});

    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/api/mgmt/plugin-storage/a');
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({method: 'PATCH'});
    expect(JSON.parse(lastBody())).toEqual({id: 'f0', ops: operations});
    expect(fetchImpl.mock.calls[0]?.[1]).not.toHaveProperty('keepalive');
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({keepalive: true});
  });

  it('ends a request when the caller aborts, and gives a save its own time limit', async () => {
    const kinds: MgmtTimeoutKind[] = [];
    const abort = new AbortController();

    fetchImpl.mockResolvedValue(jsonResponse(200, {id: 'f1', rejected: []}));

    await newClient((kind) => {
      kinds.push(kind);

      return new AbortController().signal;
    }).patchPluginStorage('a', '', [], {signal: abort.signal});

    abort.abort();

    expect(kinds).toEqual(['storage-write']);
    expect((fetchImpl.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
  });

  it.each([
    ['status', (client: ReturnType<typeof newClient>) => client.getPluginStorageStatus(), {filled: 'yes'}],
    ['read', (client: ReturnType<typeof newClient>) => client.readPluginStorage('a'), {id: 'f', entries: {k: 1}}],
    [
      'patch',
      (client: ReturnType<typeof newClient>) => client.patchPluginStorage('a', '', []),
      {id: 'f', rejected: [{key: 'k'}]},
    ],
    [
      'import',
      (client: ReturnType<typeof newClient>) => client.importPluginStorage(new Map()),
      {imported: [], skipped: [{name: 'a'}]},
    ],
  ])('treats a malformed %s answer as an error', async (_name, call, body) => {
    fetchImpl.mockResolvedValue(jsonResponse(200, body));

    await expect(call(newClient())).rejects.toMatchObject({code: 'UNKNOWN'});
  });

  it('keeps a key named __proto__ of an answer as data', async () => {
    fetchImpl.mockResolvedValue(
      new Response(
        '{"id":"f1","entries":{"__proto__":"v","k":"w"}}',
        {status: 200, headers: {'content-type': 'application/json'}},
      ),
    );

    const {entries} = await newClient().readPluginStorage('a');

    expect([...entries]).toEqual([['__proto__', 'v'], ['k', 'w']]);
  });
});
