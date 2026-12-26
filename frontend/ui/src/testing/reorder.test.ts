// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {attachReorder} from '../reorder/reorder.js';
import {layoutReorderList, moveReorderRow, reorderPointerEvent} from './reorder.js';

afterEach(() => {
  document.body.innerHTML = '';

  vi.restoreAllMocks();
});

describe('reorder testing helpers', () => {
  it('lays out flat rows with requested dimensions and creates pointer events', () => {
    const list = document.createElement('ul');

    list.innerHTML = '<li data-mndw-reorder-id="a"></li><li data-mndw-reorder-id="b"></li>';

    document.body.append(list);

    const rows = layoutReorderList(list, {rowHeight: 30, gap: 6, indent: 18, width: 240, top: 10});
    const event = reorderPointerEvent('pointerdown');

    expect(rows.get('a')?.top).toBe(10);
    expect(rows.get('b')?.top).toBe(46);
    expect(rows.get('b')?.right).toBe(240);
    expect(event.isPrimary).toBe(true);
    expect(event.buttons).toBe(1);
  });

  it('moves a row through the attached controller without pointer geometry', async () => {
    const list = document.createElement('ul');
    const moves: Array<{id: string; beforeId: string | null}> = [];

    list.innerHTML = ['a', 'b', 'c'].map((id) => {
      return `<li data-mndw-reorder-id="${id}"><button data-mndw-reorder-handle>${id}</button></li>`;
    }).join('');

    document.body.append(list);

    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          moves.push({id: move.id, beforeId: move.beforeId});

          const row = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
          const before = move.beforeId === null
            ? null
            : list.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`);

          if (row !== null) {
            list.insertBefore(row, before);
          }
        },
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });

    await moveReorderRow(list, 'c', {parentId: null, index: 0});

    expect(moves).toEqual([{id: 'c', beforeId: 'a'}]);
    expect(list.firstElementChild?.getAttribute('data-mndw-reorder-id')).toBe('c');
    expect(document.activeElement).toBe(list.querySelector('[data-mndw-reorder-id="c"] button'));
    controller.detach();
  });
});
