import {describe, expect, it} from 'vitest';
import {MENU_HISTORY_LIMIT, MenuHistory} from './menu-history.js';
import type {MenuLayoutV1} from './menu-layout.js';

const menu = (...names: string[]): MenuLayoutV1 => {
  return {version: 1, items: names.map((name) => ({kind: 'item', id: `plugin:${name}`}))};
};

describe('MenuHistory', () => {
  it('steps back and forward through the recorded states', () => {
    const history = new MenuHistory(menu('a'));

    history.record(menu('a', 'b'));
    history.record(menu('a', 'b', 'c'));

    expect(history.undo()).toEqual(menu('a', 'b'));
    expect(history.undo()).toEqual(menu('a'));
    expect(history.undo()).toBeUndefined();
    expect(history.redo()).toEqual(menu('a', 'b'));
    expect(history.redo()).toEqual(menu('a', 'b', 'c'));
    expect(history.redo()).toBeUndefined();
    expect(history.present).toEqual(menu('a', 'b', 'c'));
  });
});

describe('MenuHistory edits', () => {
  it('drops the redo branch when a new edit follows an undo', () => {
    const history = new MenuHistory(menu('a'));

    history.record(menu('b'));
    history.undo();

    expect(history.canRedo).toBe(true);

    history.record(menu('c'));

    expect(history.canRedo).toBe(false);
    expect(history.redo()).toBeUndefined();
    expect(history.undo()).toEqual(menu('a'));
  });

  it('adds no step for an edit that changes nothing, by value', () => {
    const history = new MenuHistory(menu('a'));

    expect(history.record(menu('a'))).toBe(false);
    expect(history.canUndo).toBe(false);
    expect(history.record(menu('b'))).toBe(true);
  });

  it('treats "no stored layout" as a state of its own, so a reset can be undone', () => {
    const history = new MenuHistory(menu('a'));

    history.record(null);

    expect(history.record(null)).toBe(false);
    expect(history.undo()).toEqual(menu('a'));
    expect(history.redo()).toBeNull();
  });

  it('keeps the newest 50 past states and forgets the oldest', () => {
    const history = new MenuHistory(menu('s0'));

    for (let step = 1; step <= MENU_HISTORY_LIMIT + 5; step += 1) {
      history.record(menu(`s${step}`));
    }

    let undone = 0;
    let last = history.present;

    while (history.canUndo) {
      last = history.undo() ?? last;
      undone += 1;
    }

    expect(undone).toBe(MENU_HISTORY_LIMIT);
    expect(last).toEqual(menu('s5'));
  });

  it('starts again from a new value and forgets every step', () => {
    const history = new MenuHistory(menu('a'));

    history.record(menu('b'));
    history.undo();
    history.reset(menu('z'));

    expect(history.present).toEqual(menu('z'));
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);
  });
});
