// @vitest-environment happy-dom
import {MwsReadError, type MwsSnapshot, type MwsState} from '../mws-source.js';
import {describe, expect, it, vi} from 'vitest';
import {createTestPluginContext} from './plugin-context.js';

function makeSnapshot(readAt = 1): MwsSnapshot {
  return {controller: null, extenders: [], issues: [], readAt};
}

describe('test MWS fake', () => {
  it('sets support and snapshots, emits later snapshots, and records refresh calls', async () => {
    const fixture = createTestPluginContext();
    const mws = fixture.context.device.domain.mws;
    const snapshots: MwsSnapshot[] = [];
    const states: MwsState[] = [];
    const signal = new AbortController().signal;

    mws.snapshot$.subscribe((snapshot) => snapshots.push(snapshot));
    mws.watch({intervalMs: 3_456}).subscribe((state) => states.push(state));
    fixture.mws?.setState({support: {kind: 'controller'}, refreshing: true});

    const snapshot = makeSnapshot(123);

    fixture.mws?.setSnapshot(snapshot);

    expect(mws.support).toEqual({kind: 'controller'});
    expect(mws.snapshot).toBe(snapshot);
    expect(snapshots).toEqual([snapshot]);
    expect(states.at(-1)).toEqual({support: {kind: 'controller'}, snapshot, error: null, refreshing: false});
    await expect(mws.refresh({signal})).resolves.toBe(snapshot);
    expect(fixture.mws?.refreshCalls).toEqual([{signal}]);
    expect(fixture.mws?.watchCalls).toEqual([{intervalMs: 3_456}]);
    fixture.unmount();
  });

  it('answers refresh from a callback and updates the fake snapshot', async () => {
    const snapshot = makeSnapshot(456);
    const fixture = createTestPluginContext({device: {domain: {mws: {refresh: () => snapshot}}}});
    const mws = fixture.context.device.domain.mws;

    await expect(mws.refresh()).resolves.toBe(snapshot);
    expect(fixture.mws?.snapshot).toBe(snapshot);
    fixture.unmount();
  });

  it('preserves typed read errors and rejects calls after unmount', async () => {
    const readError = new MwsReadError('NO_ANSWER', 'device offline');
    const fixture = createTestPluginContext({
      device: {domain: {mws: {refresh: () => Promise.reject(readError)}}},
    });
    const mws = fixture.context.device.domain.mws;

    await expect(mws.refresh()).rejects.toBe(readError);
    fixture.unmount();
    await expect(mws.refresh()).rejects.toMatchObject({name: 'AbortError'});
  });

  it('resolves null when support says the device is not a controller', async () => {
    const fixture = createTestPluginContext({
      device: {domain: {mws: {support: {kind: 'not-controller', reason: 'not-router-mode'}}}},
    });

    await expect(fixture.context.device.domain.mws.refresh()).resolves.toBeNull();
    fixture.unmount();
  });

  it('starts in controller support when an initial snapshot is supplied without support', () => {
    const snapshot = makeSnapshot();
    const fixture = createTestPluginContext({device: {domain: {mws: {snapshot}}}});

    expect(fixture.context.device.domain.mws.support).toEqual({kind: 'controller'});
    expect(fixture.context.device.domain.mws.snapshot).toBe(snapshot);
    fixture.unmount();
  });

  it('clears a state error when setSnapshot installs a new snapshot', () => {
    const fixture = createTestPluginContext();
    const readError = new MwsReadError('NO_ANSWER', 'offline');
    const states: MwsState[] = [];

    fixture.context.device.domain.mws.watch().subscribe((state) => states.push(state));
    fixture.mws?.setState({error: readError});
    fixture.mws?.setSnapshot(makeSnapshot(2));

    expect(states.at(-1)?.error).toBeNull();
    fixture.unmount();
  });

  it('publishes errors supplied through setState', () => {
    const fixture = createTestPluginContext();
    const readError = new MwsReadError('NO_ANSWER', 'offline');
    const states: MwsState[] = [];

    fixture.context.device.domain.mws.watch().subscribe((state) => states.push(state));
    fixture.mws?.setState({error: readError});

    expect(states.at(-1)?.error).toBe(readError);
    fixture.unmount();
  });

  it('ends watch and snapshot streams when the test plugin unmounts', () => {
    const fixture = createTestPluginContext();
    const snapshotComplete = vi.fn();
    const watchComplete = vi.fn();

    fixture.context.device.domain.mws.snapshot$.subscribe({complete: snapshotComplete});
    fixture.context.device.domain.mws.watch().subscribe({complete: watchComplete});
    fixture.unmount();

    expect(snapshotComplete).toHaveBeenCalledOnce();
    expect(watchComplete).toHaveBeenCalledOnce();
  });

  it('can omit MWS while retaining the other domain services', () => {
    const fixture = createTestPluginContext({device: {domain: {clients: {}, policies: {}}}});

    expect('mws' in fixture.context.device.domain).toBe(false);
    expect(fixture.mws).toBeUndefined();
    fixture.unmount();
  });
});
