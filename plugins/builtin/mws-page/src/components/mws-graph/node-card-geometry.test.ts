import {describe, expect, it} from 'vitest';
import {nodeBodyHeight, nodeIconBox, nodeIconsWidth, nodeLineY, nodeNameY} from './node-card-geometry';

describe('node card geometry', () => {
  it('gives the height from the load lines the settings ask for: 48, 64 and 80 at the normal text size', () => {
    expect([0, 1, 2].map((slots) => nodeBodyHeight(slots))).toEqual([48, 64, 80]);
  });

  it('multiplies every size with the text size', () => {
    expect(nodeBodyHeight(1, 2)).toBe(128);
    expect(nodeNameY(1.5)).toBe(1.5 * nodeNameY());
    expect(nodeLineY(2, 2)).toBe(2 * nodeLineY(2));
    expect(nodeIconBox(1, 180, 2)).toEqual({x: 90 - 12 - 28, y: 48, size: 28});
  });

  it('keeps the baselines apart by one line and inside the block', () => {
    expect(nodeLineY(1) - nodeLineY(0)).toBe(16);
    expect(nodeLineY(0) - nodeNameY()).toBe(18);
    expect(nodeLineY(2) + 4).toBeLessThanOrEqual(nodeBodyHeight(2));
  });

  it('stands two marks to a column, the first column at the right edge', () => {
    const boxes = [0, 1, 2, 3].map((index) => nodeIconBox(index, 180));

    expect(boxes.map(({x}) => x)).toEqual([64, 64, 44, 44]);
    expect(boxes.map(({y}) => y)).toEqual([8, 24, 8, 24]);
    // The lowest mark ends inside the smallest block.
    expect((boxes[1]?.y ?? 0) + (boxes[1]?.size ?? 0)).toBeLessThan(nodeBodyHeight(0));
  });

  it('takes from the name and from the clients line only the room of the marks beside them', () => {
    expect([0, 1, 2, 3, 4].map((count) => nodeIconsWidth(count, 0))).toEqual([0, 22, 22, 42, 42]);
    expect([0, 1, 2, 3, 4].map((count) => nodeIconsWidth(count, 1))).toEqual([0, 0, 22, 22, 42]);
    expect(nodeIconsWidth(1, 0, 2)).toBe(44);
  });
});
