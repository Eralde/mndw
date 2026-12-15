// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {CellRegistry} from './table-cells.js';
import {type CellRenderer, type Column, DETAIL_COL_ID} from './table-types.js';

interface Row {
  id: string;
  name: string;
}

interface SpyRenderer extends CellRenderer<Row> {
  mount: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

function createSpyRenderer(): SpyRenderer {
  return {
    mount: vi.fn(),
    update: vi.fn(),
    destroy: vi.fn(),
  };
}

function rendererColumn(id: string, factory: () => CellRenderer<Row>): Column<Row> {
  return {id, label: id, renderer: factory};
}

const keyOf = (row: Row) => row.id;
const readName = (_column: Column<Row>, row: Row) => row.name;

describe('CellRegistry', () => {
  let host: HTMLElement;
  let registry: CellRegistry<Row>;

  afterEach(() => {
    host.remove();
  });

  beforeEach(() => {
    host = document.createElement('div');
    registry = new CellRegistry<Row>(host);
  });

  it('mounts each custom cell once and updates on same-key replacement', () => {
    const renderer = createSpyRenderer();
    const column = rendererColumn('name', () => renderer);
    const rows = [{id: 'a', name: 'A'}];

    registry.reconcile(rows, keyOf, [column], new Set(['name']), readName);

    expect(renderer.mount).toHaveBeenCalledTimes(1);

    const replaced = [{id: 'a', name: 'A2'}];

    registry.reconcile(replaced, keyOf, [column], new Set(['name']), readName);

    expect(renderer.mount).toHaveBeenCalledTimes(1);
    expect(renderer.update).toHaveBeenCalledTimes(1);
    expect(renderer.destroy).not.toHaveBeenCalled();
    expect(renderer.update).toHaveBeenCalledWith(expect.objectContaining({value: 'A2'}));
  });

  it('destroys and remounts when the renderer factory identity changes', () => {
    const first = createSpyRenderer();
    const second = createSpyRenderer();
    const rows = [{id: 'a', name: 'A'}];

    registry.reconcile(rows, keyOf, [rendererColumn('name', () => first)], new Set(['name']), readName);
    registry.reconcile(rows, keyOf, [rendererColumn('name', () => second)], new Set(['name']), readName);

    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(second.mount).toHaveBeenCalledTimes(1);
  });

  it('destroys and remounts when the row key changes', () => {
    const renderer = createSpyRenderer();
    const column = rendererColumn('name', () => renderer);

    registry.reconcile([{id: 'a', name: 'A'}], keyOf, [column], new Set(['name']), readName);
    registry.reconcile([{id: 'b', name: 'B'}], keyOf, [column], new Set(['name']), readName);

    expect(renderer.destroy).toHaveBeenCalledTimes(1);
    expect(renderer.mount).toHaveBeenCalledTimes(2);
  });

  it('destroys on row removal', () => {
    const renderer = createSpyRenderer();
    const column = rendererColumn('name', () => renderer);

    registry.reconcile([{id: 'a', name: 'A'}], keyOf, [column], new Set(['name']), readName);
    registry.reconcile([], keyOf, [column], new Set(['name']), readName);

    expect(renderer.destroy).toHaveBeenCalledTimes(1);
  });

  it('destroys on column hide', () => {
    const renderer = createSpyRenderer();
    const column = rendererColumn('name', () => renderer);

    registry.reconcile([{id: 'a', name: 'A'}], keyOf, [column], new Set(['name']), readName);
    registry.reconcile([{id: 'a', name: 'A'}], keyOf, [column], new Set(), readName);

    expect(renderer.destroy).toHaveBeenCalledTimes(1);
  });

  it('allocates unique opaque slot ids and never collides', () => {
    const columnA = rendererColumn('a:b', () => createSpyRenderer());
    const columnB = rendererColumn('b:c', () => createSpyRenderer());
    const rows = [{id: 'a:b', name: 'x'}, {id: 'a/b', name: 'y'}];
    const columns = [columnA, columnB];

    registry.reconcile(rows, keyOf, columns, new Set(['a:b', 'b:c']), readName);

    const slots = host.querySelectorAll('[slot]');

    expect(slots).toHaveLength(4);
    expect(new Set([...slots].map((node) => node.getAttribute('slot'))).size).toBe(4);
  });

  it('re-projects a reordered entry without remounting', () => {
    const renderer = createSpyRenderer();
    const column = rendererColumn('name', () => renderer);

    registry.reconcile([{id: 'a', name: 'A'}, {id: 'b', name: 'B'}], keyOf, [column], new Set(['name']), readName);
    registry.reconcile([{id: 'b', name: 'B'}, {id: 'a', name: 'A'}], keyOf, [column], new Set(['name']), readName);

    expect(renderer.mount).toHaveBeenCalledTimes(2);
    expect(renderer.destroy).not.toHaveBeenCalled();
  });

  it('drains every entry and removes every parked node', () => {
    const column = rendererColumn('name', () => createSpyRenderer());

    registry.reconcile([{id: 'a', name: 'A'}, {id: 'b', name: 'B'}], keyOf, [column], new Set(['name']), readName);
    registry.drain();

    expect(host.querySelectorAll('[slot]')).toHaveLength(0);
  });

  it('mounts, updates, and prunes a detail renderer for expanded rows', () => {
    const detail = createSpyRenderer();
    const rows = [{id: 'a', name: 'A'}, {id: 'b', name: 'B'}];
    const detailFactory = () => detail;
    const readValue = () => undefined;

    registry.reconcile(rows, keyOf, [], new Set(['a']), readValue, new Set(['a']), detailFactory);
    expect(detail.mount).toHaveBeenCalledTimes(1);
    expect(registry.getSlotId('a', DETAIL_COL_ID)).toBeDefined();

    registry.reconcile(rows, keyOf, [], new Set(['a']), readValue, new Set(['a']), detailFactory);
    expect(detail.mount).toHaveBeenCalledTimes(1);
    expect(detail.update).toHaveBeenCalledTimes(1);

    registry.reconcile(rows, keyOf, [], new Set(['a']), readValue, new Set(), detailFactory);
    expect(detail.destroy).toHaveBeenCalledTimes(1);
    expect(registry.getSlotId('a', DETAIL_COL_ID)).toBeUndefined();
  });

  it('resolves a parked custom-cell node to its owning row key', () => {
    const renderer = createSpyRenderer();
    const column = rendererColumn('name', () => renderer);

    registry.reconcile([{id: 'a', name: 'A'}], keyOf, [column], new Set(['name']), readName);

    const parkedNode = host.querySelector('[slot]');

    expect(parkedNode).not.toBeNull();

    const child = document.createElement('span');

    parkedNode?.appendChild(child);

    expect(registry.getRowKeyForNode(parkedNode as Node)).toBe('a');
    expect(registry.getRowKeyForNode(child)).toBe('a');
    expect(registry.getRowKeyForNode(document.createElement('div'))).toBeUndefined();

    registry.reconcile([{id: 'a', name: 'A'}], keyOf, [column], new Set(), readName);

    expect(registry.getRowKeyForNode(parkedNode as Node)).toBeUndefined();
    expect(registry.getRowKeyForNode(child)).toBeUndefined();

    registry.reconcile([{id: 'b', name: 'B'}], keyOf, [column], new Set(['name']), readName);

    const drainedNode = host.querySelector('[slot]');
    const drainedChild = document.createElement('span');

    drainedNode?.appendChild(drainedChild);

    expect(drainedNode).not.toBeNull();
    expect(registry.getRowKeyForNode(drainedNode as Node)).toBe('b');
    expect(registry.getRowKeyForNode(drainedChild)).toBe('b');

    registry.drain();

    expect(registry.getRowKeyForNode(drainedNode as Node)).toBeUndefined();
    expect(registry.getRowKeyForNode(drainedChild)).toBeUndefined();
  });

  it('keeps entries whose key parts contain NUL distinct when pruning', () => {
    const first = createSpyRenderer();
    const second = createSpyRenderer();
    const columns = [
      rendererColumn('b\u0000c', () => first),
      rendererColumn('c', () => second),
    ];
    const rows = [{id: 'a', name: 'A'}, {id: 'a\u0000b', name: 'B'}];

    registry.reconcile(rows, keyOf, columns, new Set(['b\u0000c', 'c']), readName);

    const firstSlot = registry.getSlotId('a', 'b\u0000c');
    const collidingSlot = registry.getSlotId('a\u0000b', 'c');

    expect(firstSlot).toBeDefined();
    expect(collidingSlot).toBeDefined();
    expect(firstSlot).not.toBe(collidingSlot);

    registry.reconcile(rows, keyOf, columns, new Set(['b\u0000c']), readName);

    expect(registry.getSlotId('a', 'b\u0000c')).toBe(firstSlot);
    expect(registry.getSlotId('a\u0000b', 'c')).toBeUndefined();
    expect(second.destroy).toHaveBeenCalledTimes(2);
    expect(first.destroy).not.toHaveBeenCalled();
  });

  it('keeps registration and override order', () => {
    const events: string[] = [];
    const renderer = (name: string): CellRenderer<Row> => ({
      mount: () => {
        events.push(`${name}:mount`);
      },
      update: () => {
        events.push(`${name}:update`);
      },
      destroy: () => {
        events.push(`${name}:destroy`);
      },
    });
    const rows = [{id: 'a', name: 'A'}];
    const first = rendererColumn('first', () => renderer('first'));
    const second = rendererColumn('second', () => renderer('second'));
    const visible = new Set(['first', 'second']);

    registry.reconcile(rows, keyOf, [first, second], visible, readName);

    const secondSlot = registry.getSlotId('a', 'second');

    expect(events).toEqual(['first:mount', 'second:mount']);

    const override = rendererColumn('first', () => renderer('override'));

    registry.reconcile(rows, keyOf, [override, second], visible, readName);

    expect(events).toEqual([
      'first:mount',
      'second:mount',
      'first:destroy',
      'override:mount',
      'second:update',
    ]);
    expect(registry.getSlotId('a', 'second')).toBe(secondSlot);
  });
});
