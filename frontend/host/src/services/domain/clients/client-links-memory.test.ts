import type {RememberedLink} from '@mndw/sdk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {ClientLinksClient, ClientLinksReading} from './client-links-client.js';
import {
  CLIENT_LINKS_INTERVAL_MS,
  CLIENT_LINKS_RETRY_MS,
  CLIENT_LINKS_TIMEOUT_MS,
  ClientLinksMemory,
} from './client-links-memory.js';

const MAC = '02:00:00:00:00:01';
const LINK: RememberedLink = {kind: 'wired', node: {kind: 'controller'}, port: '2', band: null, seenAt: 1000};
const ON: ClientLinksReading = {state: 'on', updatedAt: 1, entries: new Map([[MAC, LINK]])};

type Read = (signal?: AbortSignal) => Promise<ClientLinksReading>;

interface Harness {
  readonly memory: ClientLinksMemory;
  readonly read: ReturnType<typeof vi.fn<Read>>;
  readonly forget: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly changes: () => number;
  readonly setVisible: (visible: boolean) => void;
  readonly endSession: () => void;
  readonly newSession: () => void;
}

function createHarness(answer: Read = () => Promise.resolve(ON)): Harness {
  const read = vi.fn<Read>(answer);
  const forget = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const client: ClientLinksClient = {read, forget};
  const target = new EventTarget();
  const fakeDocument = Object.assign(target, {visibilityState: 'visible' as DocumentVisibilityState});
  let session = new AbortController();
  let changes = 0;
  const memory = new ClientLinksMemory({
    client,
    document: fakeDocument,
    getSessionSignal: () => session.signal,
    onChange: () => {
      changes += 1;
    },
  });

  return {
    memory,
    read,
    forget,
    changes: () => changes,
    setVisible: (visible) => {
      fakeDocument.visibilityState = visible ? 'visible' : 'hidden';

      target.dispatchEvent(new Event('visibilitychange'));
    },
    endSession: () => session.abort(),
    newSession: () => {
      session = new AbortController();

      memory.reset();
    },
  };
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('reading the memory of mndwd', () => {
  it('reads once when the first watcher starts and not for the next ones', async () => {
    const {memory, read} = createHarness();

    memory.hold();
    memory.hold();

    await settle();

    expect(read).toHaveBeenCalledTimes(1);
    expect(memory.state).toBe('on');
    expect(memory.entries.get(MAC)).toEqual(LINK);
  });

  it('reads again every 5 minutes while watched and not before', async () => {
    const {memory, read} = createHarness();

    memory.hold();

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS - 1);

    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('stops reading when the last watcher leaves', async () => {
    const {memory, read} = createHarness();
    const releaseFirst = memory.hold();
    const releaseSecond = memory.hold();

    releaseFirst();

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS);

    expect(read).toHaveBeenCalledTimes(2);

    releaseSecond();
    releaseSecond();

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS * 3);

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('pauses while the tab is hidden and reads when it comes back', async () => {
    const {memory, read, setVisible} = createHarness();

    memory.hold();

    await settle();

    setVisible(false);

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS * 2);

    expect(read).toHaveBeenCalledTimes(1);

    setVisible(true);

    await settle();

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('shares a read that is in flight instead of starting a second one', async () => {
    let answer: (reading: ClientLinksReading) => void = () => undefined;
    const {memory, read, setVisible} = createHarness(() =>
      new Promise((resolve) => {
        answer = resolve;
      })
    );

    memory.hold();

    setVisible(true);

    expect(read).toHaveBeenCalledTimes(1);

    answer(ON);

    await settle();

    expect(memory.state).toBe('on');
  });
});

describe('when the memory cannot be read', () => {
  it('is unavailable after an error, drops the entries, and recovers with the next read', async () => {
    const reads: Array<ClientLinksReading | Error> = [ON, new Error('down'), ON];
    const {memory} = createHarness(() => {
      const next = reads.shift() ?? ON;

      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    });

    memory.hold();

    await settle();

    expect(memory.state).toBe('on');

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS);

    expect(memory.state).toBe('unavailable');
    expect(memory.entries.size).toBe(0);

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_RETRY_MS);

    expect(memory.state).toBe('on');
  });

  it('reads again after 30 seconds when a read failed, and after 5 minutes when it worked', async () => {
    const reads: Array<ClientLinksReading | Error> = [new Error('down'), new Error('down'), ON];
    const {memory, read} = createHarness(() => {
      const next = reads.shift() ?? ON;

      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    });

    memory.hold();

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_RETRY_MS - 1);

    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);

    expect(read).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_RETRY_MS);

    expect(read).toHaveBeenCalledTimes(3);
    expect(memory.state).toBe('on');

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS - 1);

    expect(read).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1);

    expect(read).toHaveBeenCalledTimes(4);
  });

  it('does not retry a read that failed after the tab was hidden', async () => {
    let fail: (error: Error) => void = () => undefined;
    const {memory, read, setVisible} = createHarness(() =>
      new Promise((_resolve, reject) => {
        fail = reject;
      })
    );

    memory.hold();

    setVisible(false);

    fail(new Error('down'));

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS);

    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not retry while the tab is hidden or when nobody watches', async () => {
    const {memory, read, setVisible} = createHarness(() => Promise.reject(new Error('down')));
    const release = memory.hold();

    await settle();

    setVisible(false);

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS);

    expect(read).toHaveBeenCalledTimes(1);

    setVisible(true);

    await settle();

    expect(read).toHaveBeenCalledTimes(2);

    release();

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_INTERVAL_MS);

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('gives up a read that is too slow, so that the next one can start', async () => {
    let signals: AbortSignal[] = [];
    const {memory, read} = createHarness((signal) => {
      signals = [...signals, signal as AbortSignal];

      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });

    memory.hold();

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_TIMEOUT_MS);

    expect(signals[0]?.aborted).toBe(true);
    expect(memory.state).toBe('unavailable');

    await vi.advanceTimersByTimeAsync(CLIENT_LINKS_RETRY_MS);

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads nothing once the session has ended', async () => {
    const {memory, read, endSession} = createHarness();

    endSession();

    memory.hold();

    await settle();

    expect(read).not.toHaveBeenCalled();
    expect(memory.state).toBe('unavailable');
  });
});

describe('a new session', () => {
  it('drops what was read and reads again for a watcher that stays', async () => {
    const {memory, read, newSession} = createHarness();

    memory.hold();

    await settle();

    newSession();

    expect(memory.state).toBe('unavailable');
    expect(memory.entries.size).toBe(0);

    await settle();

    expect(read).toHaveBeenCalledTimes(2);
    expect(memory.state).toBe('on');
  });

  it('ignores the answer that was on its way for the old session', async () => {
    let answer: (reading: ClientLinksReading) => void = () => undefined;
    const {memory, newSession} = createHarness(() =>
      new Promise((resolve) => {
        answer = resolve;
      })
    );

    memory.hold();

    const oldAnswer = answer;

    newSession();

    oldAnswer(ON);

    await settle();

    expect(memory.state).toBe('unavailable');
  });
});

describe('forgetting the memory', () => {
  it('empties the entries at once and reads the state again for a watcher', async () => {
    const answers = [Promise.resolve(ON), new Promise<ClientLinksReading>(() => undefined)];
    const {memory, forget, read, changes} = createHarness(() => answers.shift() ?? Promise.resolve(ON));

    memory.hold();

    await settle();

    const before = changes();

    await memory.forget();

    expect(forget).toHaveBeenCalledTimes(1);
    expect(memory.entries.size).toBe(0);
    expect(changes()).toBeGreaterThan(before);

    await settle();

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('drops a read that started before the deletion, since it may still carry the entries', async () => {
    let answer: (reading: ClientLinksReading) => void = () => undefined;
    const {memory} = createHarness(() =>
      new Promise((resolve) => {
        answer = resolve;
      })
    );

    memory.hold();

    const first = answer;

    await memory.forget();

    first(ON);

    await settle();

    expect(memory.entries.size).toBe(0);
  });

  it('keeps the entries and rejects when mndwd could not delete', async () => {
    const {memory, forget} = createHarness();

    memory.hold();

    await settle();

    forget.mockRejectedValueOnce(new Error('disk'));

    await expect(memory.forget()).rejects.toThrow('disk');
    expect(memory.entries.get(MAC)).toEqual(LINK);
  });

  it('reads again at once when the deletion failed, because mndwd may hold something else now', async () => {
    const {memory, forget, read} = createHarness();

    memory.hold();

    await settle();

    forget.mockRejectedValueOnce(new Error('disk'));

    await expect(memory.forget()).rejects.toThrow('disk');

    await settle();

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads nothing after a failed deletion when nobody watches', async () => {
    const {memory, forget, read} = createHarness();

    forget.mockRejectedValueOnce(new Error('disk'));

    await expect(memory.forget()).rejects.toThrow('disk');

    await settle();

    expect(read).not.toHaveBeenCalled();
  });

  it('deletes without a watcher and reads nothing', async () => {
    const {memory, forget, read} = createHarness();

    await memory.forget();

    expect(forget).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });
});
