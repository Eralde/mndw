// @vitest-environment happy-dom
/* eslint id-blacklist: 0, max-lines-per-function: 0 -- a test file's describe blocks and axis names */
import {describe, expect, it, vi} from 'vitest';
import {ScrollbarScheduler} from './scrollbar-scheduler.js';

class FakeObserver {
  public readonly observed = new Set<Element>();

  constructor(public readonly callback: ResizeObserverCallback) {}

  public observe(element: Element): void {
    this.observed.add(element);
  }

  public unobserve(element: Element): void {
    this.observed.delete(element);
  }

  public fire(...targets: Element[]): void {
    this.callback(targets.map((target) => ({target}) as ResizeObserverEntry), this as unknown as ResizeObserver);
  }
}

const setup = () => {
  const frames: (() => void)[] = [];
  const observers: FakeObserver[] = [];
  const cancelFrame = vi.fn();
  const scheduler = new ScrollbarScheduler({
    requestFrame: (callback) => frames.push(callback),
    cancelFrame,
    createResizeObserver: (callback) => {
      const observer = new FakeObserver(callback);

      observers.push(observer);

      return observer as unknown as ResizeObserver;
    },
  });
  const log: string[] = [];
  const client = (name: string) => ({
    measure: () => {
      log.push(`read ${name}`);

      return () => log.push(`write ${name}`);
    },
  });

  return {scheduler, frames, observers, log, client, cancelFrame};
};

describe('ScrollbarScheduler', () => {
  it('runs every read before any write, across instances', () => {
    const {scheduler, frames, log, client} = setup();
    const [a, b, c] = [client('a'), client('b'), client('c')];

    for (const instance of [a, b, c]) {
      scheduler.mark(instance);
    }

    expect(frames).toHaveLength(1);
    frames[0]?.();
    expect(log).toEqual(['read a', 'read b', 'read c', 'write a', 'write b', 'write c']);
  });

  it('asks for one frame however many instances and marks arrive', () => {
    const {scheduler, frames, client} = setup();
    const a = client('a');

    scheduler.mark(a);
    scheduler.mark(a);
    scheduler.mark(client('b'));

    expect(frames).toHaveLength(1);

    frames[0]?.();
    scheduler.mark(a);

    expect(frames).toHaveLength(2);
  });

  it('measures an instance once per frame even when it was marked twice', () => {
    const {scheduler, frames, log, client} = setup();
    const a = client('a');

    scheduler.mark(a);
    scheduler.mark(a);
    frames[0]?.();

    expect(log).toEqual(['read a', 'write a']);
  });

  it('shares one observer and flushes at once for the instances whose element resized', () => {
    const {scheduler, observers, log, client} = setup();
    const [a, b] = [client('a'), client('b')];
    const [first, second] = [document.createElement('div'), document.createElement('div')];

    scheduler.watch(a, [first]);
    scheduler.watch(b, [second]);
    observers[0]?.fire(second);

    expect(observers).toHaveLength(1);
    expect(log).toEqual(['read b', 'write b']);
  });

  it('keeps an element observed while another instance still watches it', () => {
    const {scheduler, observers, client} = setup();
    const [a, b] = [client('a'), client('b')];
    const shared = document.createElement('div');

    scheduler.watch(a, [shared]);
    scheduler.watch(b, [shared]);
    scheduler.unwatch(a);

    expect(observers[0]?.observed.has(shared)).toBe(true);

    scheduler.unwatch(b);

    expect(observers[0]?.observed.has(shared)).toBe(false);
  });

  it('replaces the watched elements on a second watch without dropping a pending mark', () => {
    const {scheduler, frames, observers, log, client} = setup();
    const a = client('a');
    const [old, next] = [document.createElement('div'), document.createElement('div')];

    scheduler.watch(a, [old]);
    scheduler.mark(a);
    scheduler.watch(a, [next]);

    expect([...(observers[0]?.observed ?? [])]).toEqual([next]);
    frames[0]?.();
    expect(log).toEqual(['read a', 'write a']);
  });

  it('forgets an unwatched instance: no read, and the pending frame is canceled when nothing is left', () => {
    const {scheduler, frames, log, client, cancelFrame} = setup();
    const a = client('a');

    scheduler.mark(a);
    scheduler.unwatch(a);

    expect(cancelFrame).toHaveBeenCalledTimes(1);

    frames[0]?.();

    expect(log).toEqual([]);
  });
});
