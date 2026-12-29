// Shared by the interface service tests: the real core `RciManager` on a fake transport.
import {type BaseHttpResponse, type HttpTransport, RciManager} from '@rci-tools/core';
import type {InterfaceReplies} from '@mndw/sdk';
import {Observable, Subject, Subscription, from, of, take, throwError} from 'rxjs';
import {vi} from 'vitest';
import {type InterfacesService, createInterfacesService} from './interfaces.service.js';

export const BATCH_MS = 5;
export const POLL_MS = 100;
export const START = 1_000_000;
// The first read of a session sends the mode alone, then its own batch: two batch windows.
export const ANSWERED = START + 2 * BATCH_MS;

export const SHOW = 'show.interface';
export const SC = 'show.sc.interface';
export const IPOE = 'show.sc.interface.ipoe';
export const IPVC = 'show.sc.interface.ipvc';
export const MODE = 'show.system.mode';
export const LAST_CHANGE = 'show.last-change';

export const SAVE = 'system.configuration.save';
export const WRITE_OK = {status: [{status: 'message', code: '0', message: 'ok'}]};
export const ERROR_STATUS = {status: [{status: 'error', code: '1', message: 'rejected', ident: 'Core::Configurator'}]};

// A body item is `{show: {interface: <data>}}`: the path is the longest known path along the chain of single keys, or
// the whole chain down to the empty object; what is left is the query's data.
function pathOf(item: Record<string, unknown>, known: ReadonlySet<string>): string {
  const keys: string[] = [];

  let node: unknown = item;

  while (typeof node === 'object' && node !== null && Object.keys(node).length === 1) {
    const [key] = Object.keys(node);

    keys.push(key ?? '');

    node = (node as Record<string, unknown>)[key ?? ''];
  }

  const prefixes = keys.map((_, index) => keys.slice(0, index + 1).join('.'));

  return prefixes.reverse().find((prefix) => known.has(prefix)) ?? keys.join('.');
}

function nest(path: string, reply: unknown): unknown {
  return path.split('.').reduceRight<unknown>((inner, key) => ({[key]: inner}), reply);
}

// Answers each query of a POST from a path → reply map the test changes between requests.
export class FakeDevice implements HttpTransport {
  public readonly posts: Array<{readonly paths: string[]; readonly body: unknown; aborted: boolean}> = [];
  /** The POSTs that carried only `show system mode`: the service reads it once per session, ahead of its batches. */
  public readonly modePosts: Array<{readonly body: unknown}> = [];
  private readonly replies = new Map<string, unknown>();
  private readonly effects = new Map<string, () => void>();
  private gate: {readonly release: Subject<void>; readonly snapshot: boolean} | null = null;
  private failure: Error | null = null;

  public set(path: string, reply: unknown): void {
    this.replies.set(path, reply);
  }

  /** Runs when a POST that carries the path arrives, before the POST is answered: a write that changes the device. */
  public onPost(path: string, effect: () => void): void {
    this.effects.set(path, effect);
  }

  /**
   * The next POST waits until the returned function is called. Its answer reflects the map at that time, or with
   * `snapshot` the map as it was when the POST arrived.
   */
  public holdNext(options: {snapshot?: boolean} = {}): () => void {
    const release = new Subject<void>();

    this.gate = {release, snapshot: options.snapshot ?? false};

    return () => release.next();
  }

  public failNext(error: Error): void {
    this.failure = error;
  }

  public postsWith(path: string): number {
    return this.posts.filter((post) => post.paths.includes(path)).length;
  }

  public post(_url: string, data: unknown): Observable<BaseHttpResponse> {
    const known = new Set(this.replies.keys());
    const paths = (data as Array<Record<string, unknown>>).map((item) => pathOf(item, known));

    // Answered at once and kept apart, so a gate, a failure or an effect set for "the next POST" meets the read it is
    // meant for, not the mode read before it.
    if (paths.length === 1 && paths[0] === MODE) {
      this.modePosts.push({body: data});

      return of<BaseHttpResponse>({status: 200, data: [nest(MODE, this.replies.get(MODE))]});
    }

    const posted = {paths, body: data, aborted: false};

    this.posts.push(posted);

    for (const path of paths) {
      this.effects.get(path)?.();
    }

    if (this.failure !== null) {
      const failure = this.failure;

      this.failure = null;

      return throwError(() => failure);
    }

    const gate = this.gate;
    const answer = (): BaseHttpResponse => ({
      status: 200,
      data: paths.map((path) => nest(path, this.replies.get(path))),
    });
    const snapshot = gate?.snapshot ? answer() : null;

    this.gate = null;

    const trigger = gate === null ? from(Promise.resolve()) : gate.release.pipe(take(1));

    // `aborted` tells a request that was unsubscribed before it was answered.
    return new Observable<BaseHttpResponse>((subscriber) => {
      let answered = false;

      const inner = trigger.subscribe(() => {
        answered = true;

        subscriber.next(snapshot ?? answer());
        subscriber.complete();
      });

      return () => {
        posted.aborted ||= !answered;

        inner.unsubscribe();
      };
    });
  }

  public get(): never {
    throw new Error('not used');
  }

  public delete(): never {
    throw new Error('not used');
  }

  public getHeader(): string | null {
    return null;
  }

  public onAuthRequest(): void {}

  public clearAuthData(): void {}
}

export function defaultDevice(): FakeDevice {
  const device = new FakeDevice();

  device.set(SHOW, {Bridge0: {state: 'up'}});
  device.set(SC, {Bridge0: {description: 'home'}});
  device.set(IPOE, {ISP: {via: 'x'}});
  device.set(IPVC, {Vc0: {vlan: 5}});
  device.set(MODE, {active: 'router', selected: 'router'});
  device.set(LAST_CHANGE, {date: 'd1', checksum: 'c1'});
  device.set(SAVE, WRITE_OK);

  return device;
}

export interface Harness {
  readonly device: FakeDevice;
  readonly rci: RciManager;
  readonly service: InterfacesService;
  readonly emitted: InterfaceReplies[];
  /** Subscribes to `replies$` (which starts the poller) and records what it emits. */
  readonly listen: () => Subscription;
  /** Aborts the auth run's signal, as a logout does, and starts a new run. */
  readonly endSession: () => void;
}

export const disposers: Array<() => void> = [];

export function setup(options: {components?: string[]; device?: FakeDevice} = {}): Harness {
  const device = options.device ?? defaultDevice();
  const rci = new RciManager('http://device', device, {batchTimeout: BATCH_MS, requestTimeout: 1_000});
  const components = options.components ?? [];

  let session = new AbortController();

  const service = createInterfacesService({
    rci,
    getDeviceInfo: () => ({components}),
    getSessionSignal: () => session.signal,
    lastChangePollMs: POLL_MS,
  });
  const emitted: InterfaceReplies[] = [];
  const subscriptions = new Subscription();

  disposers.push(() => {
    subscriptions.unsubscribe();
    rci.destroy();
  });

  return {
    device,
    rci,
    service,
    emitted,
    listen: () => {
      const subscription = service.replies$.subscribe((replies) => emitted.push(replies));

      subscriptions.add(subscription);

      return subscription;
    },
    endSession: () => {
      const ended = session;

      session = new AbortController();

      ended.abort();
    },
  };
}

// Runs the batch window and the replies of everything that was queued before.
export const settle = async (ms: number = BATCH_MS * 4): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

// The outcome is observed before the clock runs, so a rejection never goes unhandled in between.
export async function read(
  service: InterfacesService,
  options?: Parameters<InterfacesService['refresh']>[0],
): Promise<InterfaceReplies> {
  const outcome = service.refresh(options).then(
    (value) => ({value}),
    (error: unknown) => ({error}),
  );

  await settle();

  const result = await outcome;

  if ('error' in result) {
    throw result.error;
  }

  return result.value;
}
