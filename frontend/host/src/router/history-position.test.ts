import {describe, expect, it, vi} from 'vitest';
import {HistoryPosition, type HistoryPositionAdapter} from './history-position.js';

class FakeHistory implements HistoryPositionAdapter {
  public state: unknown = {};
  public readonly go = vi.fn((_delta: number): void => {});
  public readonly replaceState = vi.fn((state: unknown, _unused: string): void => {
    this.state = state;
  });
}

function stamp(state: unknown): {segment: string; position: number} | undefined {
  return (state as {mndwHistory?: {segment: string; position: number}}).mndwHistory;
}

describe('HistoryPosition', () => {
  it('adopts a stamped entry after router remount', () => {
    const history = new FakeHistory();
    const position = new HistoryPosition(history, () => 'first-segment');

    position.afterLoad({replace: false, traversal: false});

    history.state = {};

    position.afterLoad({replace: false, traversal: false});

    history.state = {...history.state as object, other: 'kept'};

    position.afterLoad({replace: false, traversal: false});

    expect(stamp(history.state)).toEqual({segment: 'first-segment', position: 1});
    expect(position.traversal()).toEqual({destination: {segment: 'first-segment', position: 1}, delta: 0});
  });
});

describe('HistoryPosition traversal', () => {
  it('adopts a stamped traversal destination and computes its position delta', () => {
    const history = new FakeHistory();
    const position = new HistoryPosition(history, () => 'segment');

    position.afterLoad({replace: false, traversal: false});

    history.state = {};

    position.afterLoad({replace: false, traversal: false});

    history.state = {mndwHistory: {segment: 'segment', position: 0}};

    expect(position.traversal()).toEqual({destination: {segment: 'segment', position: 0}, delta: -1});

    position.afterLoad({replace: false, traversal: true});

    expect(position.traversal()).toEqual({destination: {segment: 'segment', position: 0}, delta: 0});
  });

  it('keeps position unknown after traversal to an unstamped entry', () => {
    const history = new FakeHistory();
    const position = new HistoryPosition(history, () => 'segment');

    position.afterLoad({replace: false, traversal: false});

    history.state = {other: 'kept'};

    position.afterLoad({replace: false, traversal: true});

    expect(position.traversal()).toBeUndefined();
    expect(history.state).toEqual({other: 'kept'});
  });
});

describe('HistoryPosition stamping', () => {
  it('re-stamps a replaced entry at the same position and keeps other state', () => {
    const history = new FakeHistory();
    const position = new HistoryPosition(history, () => 'segment');

    position.afterLoad({replace: false, traversal: false});

    history.state = {};

    position.afterLoad({replace: false, traversal: false});

    history.state = {custom: 7};

    position.afterLoad({replace: true, traversal: false});

    expect(history.state).toEqual({custom: 7, mndwHistory: {segment: 'segment', position: 1}});
  });

  it('increments a pushed entry within the current segment', () => {
    const history = new FakeHistory();
    const position = new HistoryPosition(history, () => 'segment');

    position.afterLoad({replace: false, traversal: false});

    history.state = {};

    position.afterLoad({replace: false, traversal: false});

    expect(stamp(history.state)).toEqual({segment: 'segment', position: 1});
  });

  it.each([
    {name: 'a first load', first: true},
    {name: 'a push after an unknown traversal', first: false},
  ])('starts a new segment at position zero for $name', ({first}) => {
    const history = new FakeHistory();
    const position = new HistoryPosition(history, () => 'new-segment');

    if (!first) {
      position.afterLoad({replace: false, traversal: false});

      history.state = {};

      position.afterLoad({replace: false, traversal: true});
    }

    position.afterLoad({replace: false, traversal: false});

    expect(stamp(history.state)).toEqual({segment: 'new-segment', position: 0});
  });

  it('delegates history traversal to the injected adapter', () => {
    const history = new FakeHistory();
    const position = new HistoryPosition(history);

    position.go(-2);

    expect(history.go).toHaveBeenCalledWith(-2);
  });
});
