// @vitest-environment happy-dom
import {PluginStorageError} from '@mndw/sdk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {hostT} from './host-i18n.svelte.js';
import {MgmtError} from './mgmt-client.js';
import {
  DeviceSharedStorage,
  type PluginSharedStorageDeps,
  PluginSharedStorageService,
  SHARED_STORAGE_KEEPALIVE_BODY_BYTES,
} from './plugin-shared-storage.js';
import {SHARED_STORAGE_PATCH_BODY_BYTES} from './plugin-storage-limits.js';
import {invalidatePluginStorage} from './storage.service.js';

type Client = PluginSharedStorageDeps['mgmtClient'];
type Patch = Client['patchPluginStorage'];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });

  return {promise, resolve, reject};
};

const httpError = (status: number, code: string): MgmtError => new MgmtError('failed', code, undefined, status);

const snapshot = (entries: Record<string, string> = {}, id = 'file-1'): {id: string; entries: Map<string, string>} => {
  return {id, entries: new Map(Object.entries(entries))};
};

const saved = (id = 'file-1', rejected: Array<{key: string; reason: string}> = []): {
  id: string;
  rejected: Array<{key: string; reason: string}>;
} => ({id, rejected});

const setup = (over: Partial<Client> = {}): {
  client: { [K in keyof Client]: ReturnType<typeof vi.fn<Client[K]>> };
  toast: {warning: ReturnType<typeof vi.fn>};
  service: PluginSharedStorageService;
} => {
  const client = {
    getPluginStorageStatus: vi.fn<Client['getPluginStorageStatus']>(() => Promise.resolve({filled: true})),
    importPluginStorage: vi.fn<Client['importPluginStorage']>(() => Promise.resolve({imported: [], skipped: []})),
    listPlugins: vi.fn<Client['listPlugins']>(() => Promise.resolve([])),
    readPluginStorage: vi.fn<Client['readPluginStorage']>(() => Promise.resolve(snapshot())),
    patchPluginStorage: vi.fn<Patch>(() => Promise.resolve(saved())),
  };

  for (const [name, replacement] of Object.entries(over)) {
    Object.assign(client, {[name]: vi.fn(replacement as (...args: never[]) => unknown)});
  }

  const toast = {warning: vi.fn()};
  const service = new PluginSharedStorageService({
    mgmtClient: client,
    toast,
    labelOf: (name) => `Label of ${name}`,
  });

  return {client, toast, service};
};

const text = (bytes: number): string => 'x'.repeat(bytes);

/** Waits for a call that is expected to fail, so the failure is not left unhandled. */
const settled = async (call: Promise<unknown>): Promise<void> => {
  try {
    await call;
  } catch {
    // The test looks at the warnings, not at the error.
  }
};

const warningText = (toast: {warning: ReturnType<typeof vi.fn>}, call = 0): string => {
  return String((toast.warning.mock.calls[call] as unknown[] | undefined)?.[0]);
};

let services: PluginSharedStorageService[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});

afterEach(() => {
  for (const service of services) {
    service.dispose();
  }

  services = [];

  vi.useRealTimers();
});

const create = (over: Partial<Client> = {}): ReturnType<typeof setup> => {
  const made = setup(over);

  services.push(made.service);

  return made;
};

describe('fill', () => {
  it('sends an import even when this browser holds nothing', async () => {
    const {client, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});

    await service.fill([{name: 'a'}]);

    expect(client.importPluginStorage).toHaveBeenCalledTimes(1);
    expect(client.importPluginStorage.mock.calls[0]?.[0].size).toBe(0);
  });

  it('does not import into a device that is filled', async () => {
    const {client, service} = create();

    localStorage.setItem('mndw:plugin:a:shared:k', 'v');

    await service.fill([{name: 'a'}]);

    expect(client.importPluginStorage).not.toHaveBeenCalled();
  });

  it('copies the shared values of the installed plugins and nothing else', async () => {
    const {client, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});

    localStorage.setItem('mndw:plugin:a:shared:k1', 'v1');
    localStorage.setItem('mndw:plugin:a:instance:a:1:k', 'tile');
    localStorage.setItem('mndw:plugin:gone:shared:k', 'old');
    localStorage.setItem('mndw:plugin:a:counter', '3');

    await service.fill([{name: 'a'}]);

    expect(client.importPluginStorage.mock.calls[0]?.[0]).toEqual(
      new Map([['a', new Map([['k1', 'v1']])]]),
    );
  });

  it('moves the values of a renamed plugin to its new name before it copies', async () => {
    const {client, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});

    localStorage.setItem('mndw:plugin:old-name:shared:mode', 'compact');

    await service.fill([{name: 'new-name', renamedFrom: ['old-name']}]);

    expect(client.importPluginStorage.mock.calls[0]?.[0]).toEqual(
      new Map([['new-name', new Map([['mode', 'compact']])]]),
    );
  });

  it.each([
    ['a key over 128 bytes', () => localStorage.setItem(`mndw:plugin:big:shared:${text(129)}`, 'v')],
    ['a value that takes 64 KiB with its key', () => localStorage.setItem('mndw:plugin:big:shared:k', text(65_536))],
    [
      'more than 256 keys',
      () => {
        for (let index = 0; index < 257; index += 1) {
          localStorage.setItem(`mndw:plugin:big:shared:k${index}`, 'v');
        }
      },
    ],
    ['text with a lone surrogate', () => localStorage.setItem('mndw:plugin:big:shared:k', '\ud800')],
  ])('leaves a plugin in the browser and says so: %s', async (_name, fill) => {
    const {client, toast, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});

    fill();

    await service.fill([{name: 'big'}]);

    expect(client.importPluginStorage.mock.calls[0]?.[0].has('big')).toBe(false);
    expect(warningText(toast)).toBe(hostT('plugin-storage.not-moved', {labels: 'Label of big'}));
  });

  it('stops at the total of all plugins, in name order', async () => {
    const {client, toast, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});
    const names = Array.from({length: 18}, (_item, index) => `p${String(index + 1).padStart(2, '0')}`);

    for (const name of names) {
      localStorage.setItem(`mndw:plugin:${name}:shared:k`, text(60_000));
    }

    localStorage.setItem('mndw:plugin:p99:shared:k', 'tiny');

    await service.fill([...names, 'p99'].map((name) => ({name})));

    expect([...(client.importPluginStorage.mock.calls[0]?.[0].keys() ?? [])]).toEqual(names.slice(0, 17));
    expect(warningText(toast)).toBe(hostT('plugin-storage.not-moved', {labels: 'Label of p18, Label of p99'}));
  });

  it('warns about the plugins the device skipped', async () => {
    const {toast, service} = create({
      getPluginStorageStatus: () => Promise.resolve({filled: false}),
      importPluginStorage: () => Promise.resolve({imported: [], skipped: [{name: 'a', reason: 'quota'}]}),
    });

    await service.fill([{name: 'a'}]);

    expect(warningText(toast)).toBe(hostT('plugin-storage.not-moved', {labels: 'Label of a'}));
  });

  it('counts a device that answers conflict as filled, without a warning about the values left here', async () => {
    const {client, toast, service} = create({
      getPluginStorageStatus: () => Promise.resolve({filled: false}),
      importPluginStorage: () => Promise.reject(httpError(409, 'CONFLICT')),
    });

    localStorage.setItem('mndw:plugin:a:shared:k', 'v');

    await service.fill([{name: 'a'}]);
    await service.get('a', 'k');

    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('stops filling after another refusal, warns, and goes on reading', async () => {
    const {client, toast, service} = create({
      getPluginStorageStatus: () => Promise.resolve({filled: false}),
      importPluginStorage: () => Promise.reject(httpError(400, 'BAD_REQUEST')),
    });

    localStorage.setItem('mndw:plugin:a:shared:k', 'v');

    await service.fill([{name: 'a'}]);
    await service.get('a', 'k');

    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
    expect(warningText(toast)).toBe(hostT('plugin-storage.not-moved', {labels: 'Label of a'}));
  });

  it.each([500, 507])(
    'does not count an answer %d as filled: calls fail, and a later call tries again',
    async (status) => {
      const importPluginStorage = vi.fn<Client['importPluginStorage']>()
        .mockRejectedValueOnce(httpError(status, 'INTERNAL'))
        .mockResolvedValue({imported: [], skipped: []});
      const {client, service} = create({
        getPluginStorageStatus: () => Promise.resolve({filled: false}),
        importPluginStorage,
      });

      await service.fill([{name: 'a'}]);
      await expect(service.get('a', 'k')).rejects.toMatchObject({code: 'UNAVAILABLE'});

      expect(client.getPluginStorageStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5000);

      await expect(service.get('a', 'k')).resolves.toBeNull();
      expect(importPluginStorage).toHaveBeenCalledTimes(2);
    },
  );

  it('makes a plugin wait for the fill before it reads or writes', async () => {
    const status = deferred<{filled: boolean}>();
    const {client, service} = create({getPluginStorageStatus: () => status.promise});
    const order: string[] = [];

    client.importPluginStorage.mockImplementation(() => {
      order.push('import');

      return Promise.resolve({imported: [], skipped: []});
    });
    client.patchPluginStorage.mockImplementation(() => {
      order.push('patch');

      return Promise.resolve(saved());
    });

    void service.fill([{name: 'a'}]);

    const read = service.get('a', 'k');
    const write = service.set('a', 'k', 'v');

    await vi.advanceTimersByTimeAsync(2000);

    expect(client.readPluginStorage).not.toHaveBeenCalled();
    expect(client.patchPluginStorage).not.toHaveBeenCalled();

    status.resolve({filled: false});
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([read, write]);

    expect(order).toEqual(['import', 'patch']);
  });

  it('asks the device once however many calls come at the same time, and not again once it is filled', async () => {
    const {client, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});

    await Promise.all([service.fill([{name: 'a'}]), service.fill([{name: 'a'}]), service.get('a', 'k')]);
    await service.fill();

    expect(client.getPluginStorageStatus).toHaveBeenCalledTimes(1);
    expect(client.importPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('keeps the list of the loader for the next try', async () => {
    const importPluginStorage = vi.fn<Client['importPluginStorage']>()
      .mockRejectedValueOnce(httpError(500, 'INTERNAL'))
      .mockResolvedValue({imported: [], skipped: []});
    const {client, service} = create({
      getPluginStorageStatus: () => Promise.resolve({filled: false}),
      importPluginStorage,
    });

    await service.fill([{name: 'a'}]);
    await vi.advanceTimersByTimeAsync(5000);
    await service.get('a', 'k');

    expect(client.listPlugins).not.toHaveBeenCalled();
  });

  it('forgets the list of the loader when the login ends', async () => {
    const {client, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});

    await service.fill([{name: 'a'}]);
    service.reset();
    await service.get('a', 'k');

    expect(client.listPlugins).toHaveBeenCalledTimes(1);
  });

  it('lists the plugins itself when the loader did not start the fill', async () => {
    const {client, service} = create({
      getPluginStorageStatus: () => Promise.resolve({filled: false}),
      listPlugins: () => Promise.resolve([{name: 'a'}] as never),
    });

    localStorage.setItem('mndw:plugin:a:shared:k', 'v');

    await service.get('a', 'k');

    expect(client.importPluginStorage.mock.calls[0]?.[0]).toEqual(new Map([['a', new Map([['k', 'v']])]]));
  });
});

describe('reads', () => {
  it('shares one read among calls made at the same time', async () => {
    const read = deferred<ReturnType<typeof snapshot>>();
    const {client, service} = create({readPluginStorage: () => read.promise});
    const calls = [service.get('a', 'k1'), service.get('a', 'k2'), service.keys('a')];

    await vi.advanceTimersByTimeAsync(0);

    read.resolve(snapshot({k1: 'one', k2: 'two'}));

    await expect(Promise.all(calls)).resolves.toEqual(['one', 'two', ['k1', 'k2']]);
    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('answers from the copy for 2 seconds and asks the device again after that', async () => {
    const {client, service} = create();

    await service.get('a', 'k');
    await vi.advanceTimersByTimeAsync(1999);
    await service.get('a', 'k');

    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await service.get('a', 'k');

    expect(client.readPluginStorage).toHaveBeenCalledTimes(2);
  });

  it('fails every waiting call of a failed read, fails at once for 5 seconds, then tries again', async () => {
    const readPluginStorage = vi.fn<Client['readPluginStorage']>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValue(snapshot({k: 'v'}));
    const {service} = create({readPluginStorage});
    const first = [service.get('a', 'k'), service.get('a', 'k')];

    await expect(first[0]).rejects.toMatchObject({code: 'UNAVAILABLE'});
    await expect(first[1]).rejects.toMatchObject({code: 'UNAVAILABLE'});
    await expect(service.get('a', 'k')).rejects.toMatchObject({code: 'UNAVAILABLE'});

    expect(readPluginStorage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);

    await expect(service.get('a', 'k')).resolves.toBe('v');
    expect(readPluginStorage).toHaveBeenCalledTimes(2);
  });
});

describe('writes', () => {
  it('joins a burst of calls into one request 300 ms after the last', async () => {
    const {client, service} = create();

    void service.set('a', 'k1', '1');
    await vi.advanceTimersByTimeAsync(100);
    void service.set('a', 'k2', '2');
    void service.delete('a', 'k3');
    await vi.advanceTimersByTimeAsync(299);

    expect(client.patchPluginStorage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);
    expect(client.patchPluginStorage.mock.calls[0]?.[2]).toEqual([
      {key: 'k1', value: '1'},
      {key: 'k2', value: '2'},
      {key: 'k3', delete: true},
    ]);
  });

  it('sends at most 1 second after the first call, however often the plugin writes', async () => {
    const {client, service} = create();

    for (let index = 0; index < 10; index += 1) {
      void service.set('a', `k${index}`, 'v');
      await vi.advanceTimersByTimeAsync(200);
    }

    expect(client.patchPluginStorage.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(client.patchPluginStorage.mock.calls[0]?.[2]).toHaveLength(5);
  });

  it('keeps only the newest call of a key and settles both', async () => {
    const {client, service} = create();
    const first = service.set('a', 'k', 'one');
    const second = service.set('a', 'k', 'two');

    await vi.advanceTimersByTimeAsync(300);
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);

    expect(client.patchPluginStorage.mock.calls[0]?.[2]).toEqual([{key: 'k', value: 'two'}]);
  });

  it('answers a get right after a set with the unsent value and does not read', async () => {
    const {client, service} = create();

    void service.set('a', 'k', 'new');

    await expect(service.get('a', 'k')).resolves.toBe('new');

    void service.delete('a', 'k');

    await expect(service.get('a', 'k')).resolves.toBeNull();
    expect(client.readPluginStorage).not.toHaveBeenCalled();
  });

  it('applies unsent changes to the list of keys', async () => {
    const {service} = create({readPluginStorage: () => Promise.resolve(snapshot({a: '1', b: '2'}))});

    void service.delete('p', 'a');
    void service.set('p', 'c', '3');

    await expect(service.keys('p')).resolves.toEqual(['b', 'c']);
  });

  it('does not count the answer to a save as a read', async () => {
    const {client, service} = create();

    await service.get('a', 'k');
    await vi.advanceTimersByTimeAsync(1500);

    const write = service.set('a', 'k', 'v');

    await vi.advanceTimersByTimeAsync(300);
    await write;
    await vi.advanceTimersByTimeAsync(300);

    // 2.1 s after the read: the save at 1.8 s answered, but the copy is still older than 2 s.
    await service.get('a', 'other');

    expect(client.readPluginStorage).toHaveBeenCalledTimes(2);
  });

  it('lets a failed older save leave a newer call of the same key alone', async () => {
    const first = deferred<ReturnType<typeof saved>>();
    const patchPluginStorage = vi.fn<Patch>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});
    const older = service.set('a', 'k', 'one');

    await vi.advanceTimersByTimeAsync(300);

    const newer = service.set('a', 'k', 'two');
    const olderOutcome = older.then(() => 'saved', (error: PluginStorageError) => error.code);

    first.reject(httpError(404, 'NOT_FOUND'));

    await expect(olderOutcome).resolves.toBe('UNAVAILABLE');
    await expect(service.get('a', 'k')).resolves.toBe('two');

    await vi.advanceTimersByTimeAsync(300);
    await expect(newer).resolves.toBeUndefined();

    expect(patchPluginStorage).toHaveBeenCalledTimes(2);
    expect(patchPluginStorage.mock.calls[1]?.[2]).toEqual([{key: 'k', value: 'two'}]);
  });

  it('splits a queue over 512 KiB into requests that go one after another', async () => {
    const firstAnswer = deferred<ReturnType<typeof saved>>();
    const patchPluginStorage = vi.fn<Patch>()
      .mockReturnValueOnce(firstAnswer.promise)
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});
    const value = text(60_000);
    const writes = Array.from({length: 10}, (_item, index) => service.set('a', `k${index}`, value));

    await vi.advanceTimersByTimeAsync(300);

    expect(patchPluginStorage).toHaveBeenCalledTimes(1);

    firstAnswer.resolve(saved());
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(writes);

    const bodies = patchPluginStorage.mock.calls.map((call) => JSON.stringify(call[2]).length);

    expect(patchPluginStorage.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(patchPluginStorage.mock.calls.flatMap((call) => call[2])).toHaveLength(10);
    expect(Math.max(...bodies)).toBeLessThan(SHARED_STORAGE_PATCH_BODY_BYTES);
  });

  it.each([
    ['507', httpError(507, 'STORAGE_FULL'), 'DEVICE_FULL'],
    ['404', httpError(404, 'NOT_FOUND'), 'UNAVAILABLE'],
    ['409 stale', httpError(409, 'STALE'), 'UNAVAILABLE'],
  ])('does not send again after %s', async (_name, error, code) => {
    const {client, service} = create({patchPluginStorage: () => Promise.reject(error)});
    const outcome = service.set('a', 'k', 'v').catch((failure: PluginStorageError) => failure.code);

    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(outcome).resolves.toBe(code);
    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('drops the copy after a stale answer, so the next read asks the device', async () => {
    const patchPluginStorage = vi.fn<Patch>().mockRejectedValueOnce(httpError(409, 'STALE'));
    const {client, service} = create({patchPluginStorage});

    await service.get('a', 'k');

    const write = service.set('a', 'k', 'v');
    const outcome = write.catch(() => {});

    await vi.advanceTimersByTimeAsync(300);
    await outcome;
    await service.get('a', 'k');

    expect(client.readPluginStorage).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no connection', () => new TypeError('offline')],
    ['a timeout', () => new DOMException('timed out', 'TimeoutError')],
    ['a server error', () => httpError(503, 'BACKEND_UNAVAILABLE')],
  ])('sends the same request again after 1 s and 3 s, then fails: %s', async (_name, makeError) => {
    const {client, service} = create({patchPluginStorage: () => Promise.reject(makeError())});
    const write = service.set('a', 'k', 'v');
    const outcome = write.catch((error: PluginStorageError) => error.code);

    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2999);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);

    await expect(outcome).resolves.toBe('UNAVAILABLE');
    expect(client.patchPluginStorage).toHaveBeenCalledTimes(3);
    expect(client.patchPluginStorage.mock.calls[2]?.[2]).toEqual(client.patchPluginStorage.mock.calls[0]?.[2]);
  });

  it('rejects the keys the device refused and saves the others', async () => {
    const {service} = create({
      patchPluginStorage: () =>
        Promise.resolve(saved('file-1', [{key: 'a', reason: 'quota'}, {key: 'b', reason: 'device-full'}])),
    });
    const outcomes = [service.set('p', 'a', '1'), service.set('p', 'b', '2'), service.set('p', 'c', '3')]
      .map((write) => write.then(() => 'saved', (error: PluginStorageError) => error.code));

    await vi.advanceTimersByTimeAsync(300);

    await expect(Promise.all(outcomes)).resolves.toEqual(['QUOTA', 'DEVICE_FULL', 'saved']);
  });

  it('keeps what the device saved in the copy', async () => {
    const {client, service} = create();

    await service.get('a', 'k');

    const write = service.set('a', 'k', 'v');

    await vi.advanceTimersByTimeAsync(300);
    await write;

    await expect(service.get('a', 'k')).resolves.toBe('v');
    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('sends the id of the last read and takes the one the device answers with', async () => {
    const {client, service} = create({readPluginStorage: () => Promise.resolve(snapshot({}, 'first'))});

    await service.get('a', 'k');
    void service.set('a', 'k', '1');
    await vi.advanceTimersByTimeAsync(300);
    void service.set('a', 'k', '2');
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage.mock.calls.map((call) => call[1])).toEqual(['first', 'file-1']);
  });

  it.each([
    ['a key over 128 bytes', 'a', text(129), 'v', 'INVALID'],
    ['a lone surrogate in the key', 'a', '\ud800', 'v', 'INVALID'],
    ['a lone surrogate in the value', 'a', 'k', '\udc00', 'INVALID'],
    ['key and value over 64 KiB', 'a', 'k', text(65_536), 'QUOTA'],
  ])('refuses %s without asking the device', async (_name, plugin, key, value, code) => {
    const {client, service} = create();

    await expect(service.set(plugin, key, value)).rejects.toMatchObject({code});
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).not.toHaveBeenCalled();
  });

  it('takes a key of exactly 128 bytes and a pair of exactly 64 KiB', async () => {
    const {service} = create();
    const write = service.set('a', text(128), text(65_536 - 128));

    await vi.advanceTimersByTimeAsync(300);

    await expect(write).resolves.toBeUndefined();
  });
});

describe('leaving the page', () => {
  it('ends the open request and sends one keepalive request with the newest call of each key', async () => {
    const open = deferred<ReturnType<typeof saved>>();
    const patchPluginStorage = vi.fn<Patch>()
      .mockReturnValueOnce(open.promise)
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});

    void service.set('a', 'both', 'old');
    void service.set('a', 'sent', 's');
    await vi.advanceTimersByTimeAsync(300);

    const signal = patchPluginStorage.mock.calls[0]?.[3]?.signal;

    void service.set('a', 'both', 'new');
    void service.set('a', 'queued', 'q');

    window.dispatchEvent(new Event('pagehide'));

    expect(signal?.aborted).toBe(true);
    expect(patchPluginStorage).toHaveBeenCalledTimes(2);

    const [, , operations, options] = patchPluginStorage.mock.calls[1] ?? [];

    expect([...(operations ?? [])].sort((left, right) => left.key.localeCompare(right.key))).toEqual([
      {key: 'both', value: 'new'},
      {key: 'queued', value: 'q'},
      {key: 'sent', value: 's'},
    ]);
    expect(options).toMatchObject({keepalive: true});
  });

  it('sends without keepalive when the body is too large for it', async () => {
    const {client, service} = create();

    await service.get('a', 'other');

    void service.set('a', 'k', text(SHARED_STORAGE_KEEPALIVE_BODY_BYTES + 1));

    window.dispatchEvent(new Event('pagehide'));

    expect(client.patchPluginStorage.mock.calls[0]?.[3]).toMatchObject({keepalive: false});
  });

  it('sends the queue at once on flush and waits for the answer', async () => {
    const answer = deferred<ReturnType<typeof saved>>();
    const {client, service} = create({patchPluginStorage: () => answer.promise});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(0);

    let done = false;
    const flushed = service.flush().then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(0);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);

    answer.resolve(saved());
    await flushed;

    expect(done).toBe(true);
  });
});

describe('the end of the login and of a plugin', () => {
  it('fails waiting calls without a warning, forgets the data and starts the fill again', async () => {
    const answer = deferred<ReturnType<typeof saved>>();
    const {client, toast, service} = create({patchPluginStorage: () => answer.promise});

    await service.get('a', 'k');

    const write = service.set('a', 'k', 'v');
    const outcome = write.then(() => 'saved', (error: PluginStorageError) => error);

    await vi.advanceTimersByTimeAsync(300);

    service.reset();

    const failure = await outcome;

    expect(failure).toMatchObject({code: 'UNAVAILABLE'});

    // The facade reports a failure to the warning code; a failure of the ended login stays silent.
    service.noteFailure('a', failure);

    expect(toast.warning).not.toHaveBeenCalled();

    answer.resolve(saved());
    await service.get('a', 'k');

    expect(client.getPluginStorageStatus).toHaveBeenCalledTimes(2);
    expect(client.readPluginStorage).toHaveBeenCalledTimes(2);
  });

  it('does not warn when the daemon says the login ended', async () => {
    const {toast, service} = create({patchPluginStorage: () => Promise.reject(httpError(401, 'UNAUTHORIZED'))});
    const storage = new DeviceSharedStorage(service, 'a');
    const write = storage.set('k', 'v').catch(() => {});

    await vi.advanceTimersByTimeAsync(300);
    await write;

    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('drops the saves of a plugin deleted here and of contexts made before, but not of later ones', async () => {
    const {client, service} = create();
    const before = new DeviceSharedStorage(service, 'gone');
    const queued = service.set('gone', 'k', 'v');

    await vi.advanceTimersByTimeAsync(0);
    invalidatePluginStorage('gone');

    await expect(queued).resolves.toBeUndefined();
    await expect(before.set('k', 'later')).resolves.toBeUndefined();
    await expect(before.get('k')).rejects.toMatchObject({code: 'UNAVAILABLE'});
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).not.toHaveBeenCalled();

    void new DeviceSharedStorage(service, 'gone').set('k', 'fresh');
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);
  });
});

describe('warnings', () => {
  it.each([
    ['a failed save', () => httpError(404, 'NOT_FOUND'), 'save', 'plugin-storage.save-failed'],
    ['a failed read', () => new TypeError('offline'), 'read', 'plugin-storage.read-failed'],
    ['a failed list of keys', () => new TypeError('offline'), 'keys', 'plugin-storage.read-failed'],
    ['a full device', () => httpError(507, 'STORAGE_FULL'), 'save', 'plugin-storage.device-full'],
    ['a stale answer', () => httpError(409, 'STALE'), 'save', 'plugin-storage.stale'],
  ])('shows the text of the first case that happens: %s', async (_name, makeError, kind, key) => {
    const {toast, service} = create({
      patchPluginStorage: () => Promise.reject(makeError()),
      readPluginStorage: () => Promise.reject(makeError()),
    });
    const storage = new DeviceSharedStorage(service, 'a');
    const calls = {save: () => storage.set('k', 'v'), read: () => storage.get('k'), keys: () => storage.keys()};
    const call = calls[kind as keyof typeof calls]();
    const outcome = call.catch(() => {});

    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(4000);
    await outcome;

    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(warningText(toast)).toBe(hostT(key, {label: 'Label of a'}));
  });

  it('shows the text of a plugin that used up its space', async () => {
    const {toast, service} = create();

    await settled(new DeviceSharedStorage(service, 'a').set('k', text(65_536)));

    expect(warningText(toast)).toBe(hostT('plugin-storage.quota', {label: 'Label of a'}));
  });

  it('shows one warning per plugin however many calls fail, and one for each plugin', async () => {
    const {toast, service} = create({readPluginStorage: () => Promise.reject(new TypeError('offline'))});
    const one = new DeviceSharedStorage(service, 'a');
    const two = new DeviceSharedStorage(service, 'b');

    await settled(one.get('k'));
    await settled(one.get('k'));
    await settled(one.set('k', text(65_536)));
    await settled(two.get('k'));

    expect(toast.warning).toHaveBeenCalledTimes(2);
    expect(toast.warning.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      {key: 'plugin-shared-storage:a'},
      {key: 'plugin-shared-storage:b'},
    ]);
  });

  it.each([
    ['a key that is too long', text(129)],
    ['a lone surrogate', '\ud800'],
  ])('shows no warning for text the plugin got wrong: %s', async (_name, key) => {
    const {toast, service} = create();

    await settled(new DeviceSharedStorage(service, 'a').set(key, 'v'));

    expect(toast.warning).not.toHaveBeenCalled();
  });
});

describe('requests of one plugin', () => {
  it('lets a read wait until the open save is answered', async () => {
    const answer = deferred<ReturnType<typeof saved>>();
    const {client, service} = create({patchPluginStorage: () => answer.promise});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(300);

    const read = service.get('a', 'other');

    await vi.advanceTimersByTimeAsync(0);

    expect(client.readPluginStorage).not.toHaveBeenCalled();

    answer.resolve(saved());

    await expect(read).resolves.toBeNull();
    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('sends the next save only after the open one is answered', async () => {
    const answer = deferred<ReturnType<typeof saved>>();
    const patchPluginStorage = vi.fn<Patch>()
      .mockReturnValueOnce(answer.promise)
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});

    void service.set('a', 'one', '1');
    await vi.advanceTimersByTimeAsync(300);
    void service.set('a', 'two', '2');
    await vi.advanceTimersByTimeAsync(1000);

    expect(patchPluginStorage).toHaveBeenCalledTimes(1);

    answer.resolve(saved());
    await vi.advanceTimersByTimeAsync(0);

    expect(patchPluginStorage).toHaveBeenCalledTimes(2);
  });

  it('answers get and keys with the changes of the request that is open', async () => {
    const answer = deferred<ReturnType<typeof saved>>();
    const {client, service} = create({
      patchPluginStorage: () => answer.promise,
      readPluginStorage: () => Promise.resolve(snapshot({keep: '1', gone: '2'})),
    });

    await service.get('a', 'keep');

    void service.set('a', 'new', 'n');
    void service.delete('a', 'gone');
    await vi.advanceTimersByTimeAsync(300);

    await expect(service.get('a', 'new')).resolves.toBe('n');
    await expect(service.get('a', 'gone')).resolves.toBeNull();
    await expect(service.keys('a')).resolves.toEqual(['keep', 'new']);
    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('lets flush wait for a request that is open when nothing else is queued', async () => {
    const answer = deferred<ReturnType<typeof saved>>();
    const {service} = create({patchPluginStorage: () => answer.promise});
    let done = false;

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(300);

    const flushed = service.flush().then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(0);

    expect(done).toBe(false);

    answer.resolve(saved());
    await flushed;

    expect(done).toBe(true);
  });

  it('counts the 1 second of the next burst from its own first call', async () => {
    const {client, service} = create();

    for (let index = 0; index < 4; index += 1) {
      void service.set('a', `first${index}`, 'v');
      await vi.advanceTimersByTimeAsync(250);
    }

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 3; index += 1) {
      void service.set('a', `second${index}`, 'v');
      await vi.advanceTimersByTimeAsync(250);
    }

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);
  });
});

describe('a plugin that was deleted and installed again elsewhere', () => {
  const stale = (): Promise<never> => Promise.reject(httpError(409, 'STALE'));

  it('refuses a change that was queued while the refused request was open', async () => {
    const first = deferred<ReturnType<typeof saved>>();
    const patchPluginStorage = vi.fn<Patch>().mockReturnValueOnce(first.promise)
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});

    await service.get('a', 'k');

    const sent = service.set('a', 'x', '1').catch((error: PluginStorageError) => error.code);

    await vi.advanceTimersByTimeAsync(300);

    const queued = service.set('a', 'y', '2').catch((error: PluginStorageError) => error.code);

    first.reject(httpError(409, 'STALE'));
    await vi.advanceTimersByTimeAsync(1000);

    await expect(Promise.all([sent, queued])).resolves.toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
    expect(patchPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('keeps sending the old id, so a later change without a read is refused too', async () => {
    const {client, service} = create({patchPluginStorage: stale});

    await service.get('a', 'k');

    for (const key of ['x', 'y']) {
      const outcome = service.set('a', key, 'v').catch(() => {});

      await vi.advanceTimersByTimeAsync(300);
      await outcome;
    }

    expect(client.patchPluginStorage.mock.calls.map((call) => call[1])).toEqual(['file-1', 'file-1']);
  });

  it('refuses a queued change when a read brings another id', async () => {
    const readPluginStorage = vi.fn<Client['readPluginStorage']>()
      .mockResolvedValueOnce(snapshot({}, 'old-file'))
      .mockResolvedValue(snapshot({}, 'new-file'));
    const {client, service} = create({readPluginStorage});

    await service.get('a', 'k');
    await vi.advanceTimersByTimeAsync(2100);

    const queued = service.set('a', 'x', '1').catch((error: PluginStorageError) => error.code);

    await service.get('a', 'other');
    await vi.advanceTimersByTimeAsync(300);

    await expect(queued).resolves.toBe('UNAVAILABLE');
    expect(client.patchPluginStorage).not.toHaveBeenCalled();
  });

  it('refuses the rest of a split save', async () => {
    const patchPluginStorage = vi.fn<Patch>().mockImplementationOnce(stale)
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});
    const value = text(60_000);
    const outcomes = Array.from(
      {length: 10},
      (_item, index) =>
        service.set('a', `k${index}`, value).then(() => 'saved', (error: PluginStorageError) => error.code),
    );

    await vi.advanceTimersByTimeAsync(300);

    await expect(Promise.all(outcomes)).resolves.toEqual(Array.from({length: 10}, () => 'UNAVAILABLE'));
    expect(patchPluginStorage).toHaveBeenCalledTimes(1);
  });
});

describe('leaving the page and coming back', () => {
  const abortable = (): Patch => (_name, _id, _operations, options) => {
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  };

  it('does not send the values of a closed page again when the page comes back', async () => {
    const patchPluginStorage = vi.fn<Patch>().mockImplementationOnce(abortable())
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(300);

    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(patchPluginStorage).toHaveBeenCalledTimes(2);
  });

  it('sends the values of a closed page again only when the closing request failed', async () => {
    const patchPluginStorage = vi.fn<Patch>()
      .mockImplementationOnce(abortable())
      .mockRejectedValueOnce(new TypeError('cancelled'))
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(300);

    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(1000);

    expect(patchPluginStorage).toHaveBeenCalledTimes(3);
  });

  it('settles the calls of the aborted request and of an older call of the same key with the closing request', async () => {
    const patchPluginStorage = vi.fn<Patch>().mockImplementationOnce(abortable())
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});
    const outcomes: string[] = [];
    const note = (name: string) => (): void => {
      outcomes.push(name);
    };

    void service.set('a', 'both', 'old').then(note('old'), note('old failed'));
    void service.set('a', 'sent', 's').then(note('sent'), note('sent failed'));
    await vi.advanceTimersByTimeAsync(300);
    void service.set('a', 'both', 'new').then(note('new'), note('new failed'));

    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcomes.sort()).toEqual(['new', 'old', 'sent']);
  });

  it.each([
    ['before the first fill is done', () => {}],
    ['after the login ended', (service: PluginSharedStorageService) => service.reset()],
  ])('sends nothing when the page closes %s', async (_name, prepare) => {
    const {client, service} = create();

    prepare(service);
    void service.set('a', 'k', 'v');
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);

    expect(client.patchPluginStorage).not.toHaveBeenCalled();
  });

  it('keeps one 60,000 byte allowance for the keepalive requests of all plugins', async () => {
    const {client, service} = create();

    await service.get('a', 'x');

    for (const name of ['a', 'b', 'c']) {
      void service.set(name, 'k', text(30_000));
    }

    window.dispatchEvent(new Event('pagehide'));

    expect(client.patchPluginStorage.mock.calls.map((call) => call[3]?.keepalive)).toEqual([true, false, false]);
  });

  it('stops listening for the page closing after dispose', async () => {
    const {client, service} = create();

    await service.get('a', 'x');
    void service.set('a', 'k', 'v');
    service.dispose();
    window.dispatchEvent(new Event('pagehide'));

    expect(client.patchPluginStorage).not.toHaveBeenCalled();
  });
});

describe('a call that comes before the fill is done', () => {
  it('keeps a set that waits for the fill in the queue, so flush sends it', async () => {
    const status = deferred<{filled: boolean}>();
    const {client, service} = create({getPluginStorageStatus: () => status.promise});
    const write = service.set('a', 'k', 'v');
    const flushed = service.flush();

    await vi.advanceTimersByTimeAsync(0);

    expect(client.patchPluginStorage).not.toHaveBeenCalled();

    status.resolve({filled: true});
    await flushed;

    await expect(write).resolves.toBeUndefined();
    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('answers a get with the value of a set that waits for the fill', async () => {
    const {client, service} = create({getPluginStorageStatus: () => new Promise(() => {})});

    void service.set('a', 'k', 'v');

    await expect(service.get('a', 'k')).resolves.toBe('v');
    expect(client.readPluginStorage).not.toHaveBeenCalled();
  });

  it('drops a set that waits for the fill when its plugin is deleted', async () => {
    const status = deferred<{filled: boolean}>();
    const {client, service} = create({getPluginStorageStatus: () => status.promise});
    const write = service.set('a', 'k', 'v');

    await vi.advanceTimersByTimeAsync(0);
    invalidatePluginStorage('a');
    status.resolve({filled: true});
    await vi.advanceTimersByTimeAsync(300);

    await expect(write).resolves.toBeUndefined();
    expect(client.patchPluginStorage).not.toHaveBeenCalled();
  });

  it('sends nothing for a plugin that was deleted after its send timer fired and before the fill answered', async () => {
    const status = deferred<{filled: boolean}>();
    const {client, service} = create({getPluginStorageStatus: () => status.promise});
    const write = service.set('a', 'k', 'v');

    await vi.advanceTimersByTimeAsync(500);
    invalidatePluginStorage('a');
    status.resolve({filled: true});
    await vi.advanceTimersByTimeAsync(300);

    await expect(write).resolves.toBeUndefined();
    expect(client.patchPluginStorage).not.toHaveBeenCalled();
  });

  it.each([
    ['an answer', (status: Deferred<{filled: boolean}>) => status.resolve({filled: true})],
    ['a failure', (status: Deferred<{filled: boolean}>) => status.reject(httpError(500, 'INTERNAL'))],
  ])('ignores the result of a fill of the login that ended: %s', async (_name, finish) => {
    const old = deferred<{filled: boolean}>();
    const getPluginStorageStatus = vi.fn<Client['getPluginStorageStatus']>()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue({filled: true});
    const {service} = create({getPluginStorageStatus});

    void service.fill([{name: 'a'}]);
    await vi.advanceTimersByTimeAsync(0);
    service.reset();
    finish(old);
    await vi.advanceTimersByTimeAsync(0);

    await expect(service.get('a', 'k')).resolves.toBeNull();
    expect(getPluginStorageStatus).toHaveBeenCalledTimes(2);
  });

  it('starts the fill of a new plugin list at once, also within the pause after a failure', async () => {
    const getPluginStorageStatus = vi.fn<Client['getPluginStorageStatus']>()
      .mockRejectedValueOnce(httpError(500, 'INTERNAL'))
      .mockResolvedValue({filled: true});
    const {service} = create({getPluginStorageStatus});

    await service.fill([{name: 'a'}]);
    await service.fill([{name: 'a'}]);

    expect(getPluginStorageStatus).toHaveBeenCalledTimes(2);
  });

  it('moves nothing and goes on when the browser does not let the host read its storage', async () => {
    const {client, service} = create({getPluginStorageStatus: () => Promise.resolve({filled: false})});
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

    const blocked = (): never => {
      throw new DOMException('blocked', 'SecurityError');
    };

    Object.defineProperty(globalThis, 'localStorage', {configurable: true, get: blocked});

    try {
      await service.fill([{name: 'a'}]);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', descriptor ?? {value: undefined, configurable: true});
    }

    expect(client.importPluginStorage.mock.calls[0]?.[0].size).toBe(0);
  });
});

describe('the copy of a plugin', () => {
  it('leaves a refused value out of the copy and takes a deleted key out', async () => {
    const {client, service} = create({
      patchPluginStorage: () => Promise.resolve(saved('file-1', [{key: 'refused', reason: 'quota'}])),
      readPluginStorage: () => Promise.resolve(snapshot({refused: 'old', gone: 'x'})),
    });

    await service.get('a', 'refused');

    const refused = service.set('a', 'refused', 'new').catch(() => {});
    const gone = service.delete('a', 'gone');

    await vi.advanceTimersByTimeAsync(300);
    await Promise.all([refused, gone]);

    await expect(service.get('a', 'refused')).resolves.toBe('old');
    await expect(service.get('a', 'gone')).resolves.toBeNull();
    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('is not kept fresh by a clock that was set back', async () => {
    const {client, service} = create();

    await service.get('a', 'k');
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(3000);
    await service.get('a', 'k');

    expect(client.readPluginStorage).toHaveBeenCalledTimes(2);
  });

  it('is as old as the request that read it, not as the answer', async () => {
    const readPluginStorage = vi.fn<Client['readPluginStorage']>(() => {
      return new Promise((resolve) => setTimeout(() => resolve(snapshot()), 1500));
    });
    const {service} = create({readPluginStorage});
    const first = service.get('a', 'k');

    await vi.advanceTimersByTimeAsync(1500);
    await first;
    await vi.advanceTimersByTimeAsync(500);

    const second = service.get('a', 'k');

    await vi.advanceTimersByTimeAsync(1500);
    await second;

    expect(readPluginStorage).toHaveBeenCalledTimes(2);
  });
});

describe('a plugin that was deleted or a login that ended', () => {
  it('stops the open request of a plugin that was deleted', async () => {
    const patchPluginStorage = vi.fn<Patch>(() => new Promise(() => {}));
    const {service} = create({patchPluginStorage});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(300);

    const signal = patchPluginStorage.mock.calls[0]?.[3]?.signal;

    invalidatePluginStorage('a');

    expect(signal?.aborted).toBe(true);
  });

  it('refuses every call of a context made before the login ended, and keeps quiet about it', async () => {
    const {client, toast, service} = create();
    const before = new DeviceSharedStorage(service, 'a');

    service.reset();

    await expect(before.set('k', 'v')).resolves.toBeUndefined();
    await expect(before.get('k')).rejects.toMatchObject({code: 'UNAVAILABLE'});
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});

describe('more warnings and input', () => {
  it.each([
    ['a read', {readPluginStorage: () => Promise.reject(httpError(401, 'UNAUTHORIZED'))}],
    ['the fill', {getPluginStorageStatus: () => Promise.reject(httpError(401, 'UNAUTHORIZED'))}],
  ])('shows no warning when the device answers 401 to %s', async (_name, over) => {
    const {toast, service} = create(over);

    await settled(new DeviceSharedStorage(service, 'a').get('k'));

    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('shows no second warning for a plugin that the "not moved" warning named', async () => {
    const {toast, service} = create({
      getPluginStorageStatus: () => Promise.resolve({filled: false}),
      importPluginStorage: () => Promise.resolve({imported: [], skipped: [{name: 'a', reason: 'quota'}]}),
    });

    await service.fill([{name: 'a'}, {name: 'b'}]);
    await settled(new DeviceSharedStorage(service, 'a').set('k', text(65_536)));

    expect(toast.warning).toHaveBeenCalledTimes(1);

    await settled(new DeviceSharedStorage(service, 'b').set('k', text(65_536)));

    expect(toast.warning).toHaveBeenCalledTimes(2);
  });

  it('turns the key and the value into text before it sends or looks them up', async () => {
    const {client, service} = create();
    const storage = new DeviceSharedStorage(service, 'a');

    void storage.set(5 as unknown as string, true as unknown as string);
    void storage.delete(6 as unknown as string);

    await expect(storage.get(5 as unknown as string)).resolves.toBe('true');

    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage.mock.calls[0]?.[2]).toEqual([{key: '5', value: 'true'}, {key: '6', delete: true}]);
  });

  it.each([
    ['a key over 128 bytes', text(129)],
    ['a lone surrogate in the key', '\ud800'],
  ])('refuses to delete %s without asking the device', async (_name, key) => {
    const {client, service} = create();

    await expect(service.delete('a', key)).rejects.toMatchObject({code: 'INVALID'});
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).not.toHaveBeenCalled();
  });
});

describe('the request that carries a whole queue', () => {
  it('counts the id and the braces of the request body against the limit', async () => {
    const {client, service} = create();
    const sizes = [...Array.from({length: 10}, () => 52_000), 3885];

    // The operations alone take 524,150 bytes: under the limit, but not with the rest of the body.
    sizes.forEach((size, index) => void service.set('a', `k${index}`, text(size)));
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(2);
  });
});

describe('the closing page and the requests of the plugin', () => {
  const abortable = (): Patch => (_name, _id, _operations, options) => {
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  };

  it('does not trust a read that was open when the page closed', async () => {
    const read = deferred<ReturnType<typeof snapshot>>();
    const readPluginStorage = vi.fn<Client['readPluginStorage']>()
      .mockResolvedValueOnce(snapshot())
      .mockReturnValueOnce(read.promise)
      .mockResolvedValue(snapshot());
    const {service} = create({readPluginStorage});

    await service.get('a', 'warm');
    await vi.advanceTimersByTimeAsync(2100);

    const open = service.get('a', 'k');

    void service.set('a', 'other', 'v');
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event('pagehide'));
    read.resolve(snapshot());
    await open;
    await service.get('a', 'k');

    expect(readPluginStorage).toHaveBeenCalledTimes(3);
  });

  it('keeps a read that was queued before the page closed waiting for the closing request', async () => {
    const closing = deferred<ReturnType<typeof saved>>();
    const patchPluginStorage = vi.fn<Patch>()
      .mockImplementationOnce(abortable())
      .mockReturnValueOnce(closing.promise)
      .mockResolvedValue(saved());
    const {client, service} = create({patchPluginStorage});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(2300);

    const read = service.get('a', 'other');

    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);

    expect(client.readPluginStorage).not.toHaveBeenCalled();

    closing.resolve(saved());
    await read;

    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
  });

  it('keeps a save that was queued before the page closed waiting for the closing request', async () => {
    const closing = deferred<ReturnType<typeof saved>>();
    const patchPluginStorage = vi.fn<Patch>()
      .mockImplementationOnce(abortable())
      .mockReturnValueOnce(closing.promise)
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});

    void service.set('a', 'first', '1');
    await vi.advanceTimersByTimeAsync(300);
    void service.set('a', 'second', '2');
    await vi.advanceTimersByTimeAsync(400);

    window.dispatchEvent(new Event('pagehide'));
    void service.set('a', 'third', '3');
    await vi.advanceTimersByTimeAsync(0);

    expect(patchPluginStorage).toHaveBeenCalledTimes(2);

    closing.resolve(saved());
    await vi.advanceTimersByTimeAsync(300);

    expect(patchPluginStorage).toHaveBeenCalledTimes(3);
  });

  it('does not send a save again that the page closed during its pause', async () => {
    const patchPluginStorage = vi.fn<Patch>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValue(saved());
    const {service} = create({patchPluginStorage});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(400);

    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(patchPluginStorage).toHaveBeenCalledTimes(2);
  });

  it('does not read a plugin that was deleted while its read waited for the open save', async () => {
    const answer = deferred<ReturnType<typeof saved>>();
    const {client, service} = create({patchPluginStorage: () => answer.promise});

    void service.set('a', 'k', 'v');
    await vi.advanceTimersByTimeAsync(300);

    const read = service.get('a', 'other').catch((error: PluginStorageError) => error.code);

    await vi.advanceTimersByTimeAsync(0);
    invalidatePluginStorage('a');
    answer.resolve(saved());

    await expect(read).resolves.toBe('UNAVAILABLE');
    expect(client.readPluginStorage).not.toHaveBeenCalled();
  });

  it('stops listening for removed plugins after dispose', async () => {
    const {client, service} = create();

    void service.set('a', 'k', 'v');
    service.dispose();
    invalidatePluginStorage('a');
    await vi.advanceTimersByTimeAsync(300);

    expect(client.patchPluginStorage).toHaveBeenCalledTimes(1);
  });
});

describe('a plugin that is removed while its data is read', () => {
  it('fails the read quietly, and does not keep what it brought', async () => {
    const read = deferred<ReturnType<typeof snapshot>>();
    const {client, toast, service} = create({readPluginStorage: () => read.promise});
    const storage = new DeviceSharedStorage(service, 'a');
    const outcome = storage.get('k').catch((error: PluginStorageError) => error.code);

    await vi.advanceTimersByTimeAsync(0);
    invalidatePluginStorage('a');
    read.resolve(snapshot({k: 'old'}));

    await expect(outcome).resolves.toBe('UNAVAILABLE');
    expect(toast.warning).not.toHaveBeenCalled();
    expect(client.readPluginStorage).toHaveBeenCalledTimes(1);
  });
});

describe('a failed fill seen by a call', () => {
  it.each([
    ['a read', 'plugin-storage.read-failed', (storage: DeviceSharedStorage) => storage.get('k')],
    ['a save', 'plugin-storage.save-failed', (storage: DeviceSharedStorage) => storage.set('k', 'v')],
  ])('tells %s in the text of its own kind, and sends nothing', async (_name, key, call) => {
    const {client, toast, service} = create({getPluginStorageStatus: () => Promise.reject(httpError(500, 'INTERNAL'))});
    const outcome = call(new DeviceSharedStorage(service, 'a')).catch((error: PluginStorageError) => error.code);

    await vi.advanceTimersByTimeAsync(300);

    await expect(outcome).resolves.toBe('UNAVAILABLE');
    expect(warningText(toast)).toBe(hostT(key, {label: 'Label of a'}));
    expect(client.patchPluginStorage).not.toHaveBeenCalled();
    expect(client.readPluginStorage).not.toHaveBeenCalled();
  });

  it('names a plugin in the "not moved" warning only once in a page visit', async () => {
    const {toast, service} = create({
      getPluginStorageStatus: () => Promise.resolve({filled: false}),
      importPluginStorage: () => Promise.resolve({imported: [], skipped: [{name: 'a', reason: 'quota'}]}),
    });

    await service.fill([{name: 'a'}]);
    service.reset();
    await service.fill([{name: 'a'}]);

    expect(toast.warning).toHaveBeenCalledTimes(1);
  });
});
