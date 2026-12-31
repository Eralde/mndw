import {describe, expect, it} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {DEFAULT_LAYOUT_CONFIG} from './graph-layout';
import {
  EDGE_LABEL_GAP,
  columnEdgePath,
  columnTrunkPath,
  edgeLabelPosition,
  edgeMidpoint,
  edgePath,
  effectivePosition,
  firstLoadLineY,
  nodeBodyHeight,
  nodeClass,
  pathSelectionClass,
  signalBars,
} from './graph-rendering';

const node = (id: string, isController = false): MwsNode => {
  return {
    id,
    name: id,
    model: null,
    isController,
    isOnline: true,
    children: [],
    parent: null,
    clients: [],
    backhaul: null,
    mwsdStatus: undefined,
    persistentSession: undefined,
  } as MwsNode;
};

describe('graph rendering helpers', () => {
  it('builds a stable edge path from effective positions', () => {
    expect(edgePath({source: {x: 10, y: 20}, target: {x: 30, y: 80}})).toBe('M 10 52 C 10 50 30 50 30 48');
  });

  it('starts the edge below an expanded source box and keeps the target edge on its top border', () => {
    expect(
      edgePath(
        {source: {x: 10, y: 20}, target: {x: 30, y: 80}},
        {
          source: nodeBodyHeight(false, 1) - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2,
          target: DEFAULT_LAYOUT_CONFIG.nodeHeight / 2,
        },
      ),
    ).toBe('M 10 56 C 10 52 30 52 30 48');
  });

  it('sizes the node box by the card parts that are present', () => {
    expect(nodeBodyHeight(false, 0)).toBe(48);
    expect(nodeBodyHeight(true, 0)).toBe(68);
    expect(nodeBodyHeight(false, 1)).toBe(68);
    expect(nodeBodyHeight(true, 1)).toBe(88);
    expect(nodeBodyHeight(false, 2)).toBe(84);
    expect(nodeBodyHeight(true, 2)).toBe(104);
    expect(nodeBodyHeight(false, 0, 3)).toBe(67);
  });

  it('places the load part one gap below the part above it', () => {
    expect(firstLoadLineY(false)).toBe(25);
    expect(firstLoadLineY(true)).toBe(45);
  });

  it('places an edge label above the top-left corner of the target card', () => {
    expect(edgeLabelPosition({x: 100, y: 200})).toEqual({
      x: 100 - DEFAULT_LAYOUT_CONFIG.nodeWidth / 2,
      y: 200 - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 - EDGE_LABEL_GAP,
    });
  });

  it('derives the label position from a dragged node position', () => {
    const positioned = {node: node('child'), x: 0, y: 0};
    const dragged = new Map([['child', {x: 300, y: 400}]]);

    expect(edgeLabelPosition(effectivePosition(positioned, new Map(), dragged))).toEqual({
      x: 300 - DEFAULT_LAYOUT_CONFIG.nodeWidth / 2,
      y: 400 - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 - EDGE_LABEL_GAP,
    });
  });

  it('projects selected path classes for nodes and edges', () => {
    const root = node('root', true);
    const child = node('child');
    const selection = {selected: child, path: new Set(['root', 'child']), reachedController: true};

    expect(nodeClass(child, selection)).toContain('selected');
    expect(pathSelectionClass({source: {node: root}, target: {node: child}}, selection)).toBe('on-path');
  });

  it('uses a class without warning styling while a node reboots or connects', () => {
    const selection = {selected: null, path: new Set<string>(), reachedController: false};
    const classes = (overrides: Partial<MwsNode>) => nodeClass({...node('child'), ...overrides}, selection);

    expect(classes({persistentSession: false})).toContain('persistent-failing');
    expect(classes({persistentSession: false, connectionState: 'reconnecting'})).toContain('persistent-reconnecting');
    expect(classes({persistentSession: true, connectionState: 'rebooting'})).toContain('persistent-reconnecting');
    expect(classes({persistentSession: false, connectionState: 'rebooting'})).not.toContain('persistent-failing');
  });

  it('adds the busy class only when load highlighting asks for it', () => {
    const selection = {selected: null, path: new Set<string>(), reachedController: false};

    expect(nodeClass(node('child'), selection, true)).toContain('load-high');
    expect(nodeClass(node('child'), selection, false)).not.toContain('load-high');
    expect(nodeClass(node('child'), selection)).not.toContain('load-high');
  });

  describe('edgeMidpoint', () => {
    it('returns the x-center for a straight vertical edge', () => {
      const mid = edgeMidpoint({x: 100, y: 0}, {x: 100, y: 200});

      expect(mid.x).toBeCloseTo(100);
    });

    it('returns x-center between horizontally offset endpoints', () => {
      const mid = edgeMidpoint({x: 0, y: 0}, {x: 200, y: 200});

      expect(mid.x).toBeCloseTo(100);
    });

    it('returns a y value between the two endpoints', () => {
      const mid = edgeMidpoint({x: 100, y: 0}, {x: 100, y: 400});

      expect(mid.y).toBeGreaterThan(0);
      expect(mid.y).toBeLessThan(400);
    });
  });

  describe('signalBars', () => {
    it('returns 3 for good quality', () => {
      expect(signalBars('good')).toBe(3);
    });

    it('returns 2 for fair quality', () => {
      expect(signalBars('fair')).toBe(2);
    });

    it('returns 1 for weak quality', () => {
      expect(signalBars('weak')).toBe(1);
    });

    it('returns 1 for unknown quality', () => {
      expect(signalBars('unknown')).toBe(1);
    });
  });

  it('draws a column as one line down from the parent and a short line across to each child', () => {
    const parent = {x: 90, y: 32};
    const child = {x: 118, y: 150};

    // 8 px inside the parent's left side (0), down from its bottom (a 64 px block, center 32) to the last child.
    expect(columnTrunkPath({source: parent, target: child}, 32)).toBe('M 8 64 V 150');
    expect(columnEdgePath({source: parent, target: child})).toBe('M 8 150 H 28');
  });

  it('draws the line of a deep column halfway to the child when the step is under 16 px', () => {
    const parent = {x: 90, y: 32};
    const child = {x: 98, y: 150};

    expect(columnEdgePath({source: parent, target: child})).toBe('M 4 150 H 8');
    expect(columnTrunkPath({source: parent, target: child}, 32)).toBe('M 4 64 V 150');
  });
});
