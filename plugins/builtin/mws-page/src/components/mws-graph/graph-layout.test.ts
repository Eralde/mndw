import {describe, expect, it} from 'vitest';
import {loadFixture} from '../../fixtures/load';
import {fixtureMwsNodes, mwsNodesFromReply} from '../../test-support/mws-data-test-support';
import {buildMap} from '../../domain/mws/map-builder';
import type {ControllerInfo, MwsNode} from '../../domain/mws/mws.types';
import {edgeLabelPosition, effectivePosition} from './graph-rendering';
import {nodeBodyHeight} from './node-card-geometry';
import {
  DEFAULT_LAYOUT_CONFIG,
  type GraphLayout,
  NODE_ROW_CLEARANCE,
  type PositionedNode,
  layoutColumn,
  layoutConfigFor,
  layoutForest,
  topologySignature,
} from './graph-layout';
import {edgeType} from './link-quality';

const CONTROLLER: ControllerInfo = {
  mac: '02:7d:4a:91:c3:10',
  ip: null,
  name: 'Router',
  model: null,
  firmware: null,
  interfaceUptime: null,
  isOnline: true,
};

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function makeNode(id: string): MwsNode {
  return {
    id,
    cid: null,
    name: id,
    model: null,
    ip: null,
    mac: id,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: false,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
  };
}

function link(parent: MwsNode, child: MwsNode): void {
  child.parent = {type: 'wired', node: parent};

  parent.children.push({type: 'wired', node: child});
}

function chain(ids: readonly string[]): MwsNode {
  const nodes = ids.map(makeNode);

  for (let index = 1; index < nodes.length; index += 1) {
    link(nodes[index - 1], nodes[index]);
  }

  return nodes[0];
}

const RING_MARGIN = 5;

function cardBox(node: PositionedNode, height: number): Box {
  return {
    left: node.x - DEFAULT_LAYOUT_CONFIG.nodeWidth / 2 - RING_MARGIN,
    top: node.y - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 - RING_MARGIN,
    right: node.x + DEFAULT_LAYOUT_CONFIG.nodeWidth / 2 + RING_MARGIN,
    bottom: node.y - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 + height + RING_MARGIN,
  };
}

function labelBox(position: {x: number; y: number}, labelHeight: number): Box {
  const label = edgeLabelPosition(position);

  return {left: label.x, top: label.y - labelHeight, right: label.x + 120, bottom: label.y};
}

function intersects(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function assertNoOverlaps(
  layout: GraphLayout,
  blockHeight: number,
  manual: ReadonlyMap<string, {x: number; y: number}> = new Map(),
  labelHeight = 16,
): void {
  const positionOf = (node: PositionedNode): {x: number; y: number} =>
    effectivePosition(node, manual, new Map(), layout.rowShifts.get(node.rowY) ?? 0);
  const cards = layout.nodes.map((node) => ({
    id: node.node.id,
    box: cardBox({...node, ...positionOf(node)}, blockHeight),
  }));
  const labels = layout.edges.map((edge) => ({
    left: edge.source.node.id,
    target: edge.target.node.id,
    box: labelBox(positionOf(edge.target), labelHeight),
  }));

  for (let index = 0; index < cards.length; index += 1) {
    for (let other = index + 1; other < cards.length; other += 1) {
      expect(intersects(cards[index].box, cards[other].box), `${cards[index].id} vs ${cards[other].id}`).toBe(false);
    }

    for (const label of labels) {
      expect(intersects(cards[index].box, label.box), `${cards[index].id} vs label ${label.left}->${label.target}`)
        .toBe(false);
    }
  }
}

describe('layoutForest', () => {
  it('positions every node without caching edge type', () => {
    const roots = buildMap(fixtureMwsNodes(), [], CONTROLLER);
    const layout = layoutForest(roots);

    expect(layout.nodes).toHaveLength(3);
    expect(layout.edges).toHaveLength(2);
    expect(layout.edges.every((edge) => !('type' in edge))).toBe(true);
    expect(layout.edges.map((edge) => edgeType(edge.target.node)).sort()).toEqual(['wired', 'wireless']);
    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBeGreaterThan(0);

    for (const positioned of layout.nodes) {
      expect(Number.isFinite(positioned.x)).toBe(true);
      expect(Number.isFinite(positioned.y)).toBe(true);
    }

    const byId = new Map(layout.nodes.map((positioned) => [positioned.node.id, positioned]));
    const controller = byId.get('02:7d:4a:91:c3:10');
    const buddy = byId.get('02:7d:4a:91:c3:21');

    expect((controller as {y: number}).y).toBeLessThan((buddy as {y: number}).y);
  });

  it('lays out detached trees side by side without overlap', () => {
    const offline = {cid: 'c1', mac: 'aa:00:00:00:00:01'};
    const roots = buildMap(
      mwsNodesFromReply([...loadFixture<object[]>('show-mws-member.json'), offline]),
      [],
      CONTROLLER,
    );
    const layout = layoutForest(roots);
    const xs = layout.nodes.map((positioned) => positioned.x);

    expect(layout.nodes).toHaveLength(4);
    expect(new Set(xs.map((x) => Math.round(x))).size).toBeGreaterThan(1);

    const largestTreeIds = new Set([
      '02:7d:4a:91:c3:10',
      '02:7d:4a:91:c3:21',
      '02:7d:4a:91:c3:32',
    ]);
    const largestTreeXs = layout.nodes
      .filter((positioned) => largestTreeIds.has(positioned.node.id))
      .map((positioned) => positioned.x);
    const largestTreeCenter = (Math.min(...largestTreeXs) + Math.max(...largestTreeXs)) / 2;

    expect(largestTreeCenter).toBeCloseTo(layout.width / 2, 5);
  });

  it.each([
    {loadSlots: 0, scale: 1},
    {loadSlots: 1, scale: 1},
    {loadSlots: 2, scale: 1},
    {loadSlots: 1, scale: 2},
  ])(
    'keeps blocks with $loadSlots load slots at text scale $scale clear of blocks and link labels',
    ({loadSlots, scale}) => {
      const root = chain(['root', 'one', 'two', 'three', 'four', 'five']);
      const height = nodeBodyHeight(loadSlots, scale);
      const layout = layoutForest([root], DEFAULT_LAYOUT_CONFIG, height, NODE_ROW_CLEARANCE * scale);

      assertNoOverlaps(layout, height, new Map(), 16 * scale);
    },
  );

  it('moves every row down by how far the block height is over the grid, and a little more', () => {
    const root = makeNode('root');
    const tall = makeNode('tall');
    const short = makeNode('short');
    const deep = makeNode('deep');
    const deepest = makeNode('deepest');

    link(root, tall);
    link(root, short);
    link(tall, deep);
    link(deep, deepest);

    const height = nodeBodyHeight(2);
    const layout = layoutForest([root], DEFAULT_LAYOUT_CONFIG, height);
    const byId = new Map(layout.nodes.map((positioned) => [positioned.node.id, positioned]));

    assertNoOverlaps(layout, height);

    const rowY = (id: string): number => byId.get(id)?.y ?? Number.NaN;

    // The grid pitch is 112 px; an 80 px block is 16 px over the grid height, and 8 px are kept for the link label.
    expect(rowY('tall')).toBe(rowY('root') + 112 + 24);
    expect(rowY('deep')).toBe(rowY('tall') + 112 + 24);
    expect(rowY('deepest')).toBe(rowY('deep') + 112 + 24);
    expect([...layout.rowShifts.values()]).toEqual([0, 24, 48, 72]);
    expect(layout.height).toBe(rowY('deepest') - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 + height);
  });

  it('keeps a saved sideways position on its row while the blocks grow', () => {
    const root = chain(['root', 'one', 'two', 'three']);
    const before = layoutForest([root], DEFAULT_LAYOUT_CONFIG, nodeBodyHeight(1));
    const savedNode = before.nodes.find((positioned) => positioned.node.id === 'one');

    if (savedNode === undefined) {
      throw new Error('saved node missing from the first layout');
    }

    const manual = new Map([['one', {x: savedNode.x + 20, y: savedNode.rowY}]]);
    const after = layoutForest([root], DEFAULT_LAYOUT_CONFIG, nodeBodyHeight(2));
    const positioned = after.nodes.find((entry) => entry.node.id === 'one');

    if (positioned === undefined) {
      throw new Error('saved node missing from the second layout');
    }

    const rendered = effectivePosition(positioned, manual, new Map(), after.rowShifts.get(positioned.rowY) ?? 0);

    expect(rendered.x).toBe(savedNode.x + 20);
    expect(rendered.y).toBe(positioned.y);
    assertNoOverlaps(after, nodeBodyHeight(2), manual);
  });

  it('handles an empty forest', () => {
    expect(layoutForest([])).toEqual({nodes: [], edges: [], width: 0, height: 0, rowShifts: new Map()});
  });

  it('signatures only include sorted node-to-parent relationships', () => {
    const roots = buildMap(fixtureMwsNodes(), [], CONTROLLER);
    const copy = buildMap(fixtureMwsNodes(), [], CONTROLLER);

    copy[0].children[0].node.name = 'Changed metric snapshot';

    expect(topologySignature(roots)).toBe(topologySignature(copy));
    expect(topologySignature(roots)).toContain('02:7d:4a:91:c3:21>02:7d:4a:91:c3:10');
  });
});

describe('layoutConfigFor', () => {
  it('is the grid of the saved arrangements at the normal text size', () => {
    expect(layoutConfigFor(1)).toEqual(DEFAULT_LAYOUT_CONFIG);
  });

  it('grows the block evenly with the text, to 206 px at 200 %', () => {
    expect([1.25, 1.5, 2].map((scale) => layoutConfigFor(scale).nodeWidth)).toEqual([186.5, 193, 206]);
  });

  it('keeps neighbors of a saved arrangement apart at every text size, 16 px at least', () => {
    const root = makeNode('root');

    link(root, makeNode('left'));
    link(root, makeNode('right'));

    const [left, right] = layoutForest([root]).nodes.filter(({node}) => node.id !== 'root').map(({x}) => x).sort();
    const pitch = (right ?? 0) - (left ?? 0);

    expect(pitch).toBe(228);

    for (const scale of [1, 1.25, 1.5, 2]) {
      expect(pitch - layoutConfigFor(scale).nodeWidth, `scale ${scale}`).toBeGreaterThanOrEqual(16);
    }
  });
});

describe('layoutColumn', () => {
  const height = nodeBodyHeight(1);
  const left = (positioned: PositionedNode): number => positioned.x - DEFAULT_LAYOUT_CONFIG.nodeWidth / 2;

  it('puts the controller first, a child a step right of its parent, and a parentless extender last', () => {
    const controller = makeNode('controller');
    const first = makeNode('first');
    const nested = makeNode('nested');
    const second = makeNode('second');
    const loose = makeNode('loose');

    controller.isController = true;
    loose.isOnline = false;

    link(controller, first);
    link(first, nested);
    link(controller, second);

    const layout = layoutColumn([loose, controller], 375, height);

    expect(layout.nodes.map(({node}) => node.id)).toEqual(['controller', 'first', 'nested', 'second', 'loose']);
    expect(layout.nodes.map(left)).toEqual([0, 28, 56, 28, 0]);
    expect(layout.edges.map(({source, target}) => `${source.node.id}>${target.node.id}`))
      .toEqual(['controller>first', 'first>nested', 'controller>second']);
  });

  it('stacks blocks by their height with the same gap, and reports where the last one ends', () => {
    const controller = makeNode('controller');
    const first = makeNode('first');
    const second = makeNode('second');

    controller.isController = true;

    link(controller, first);
    link(controller, second);

    const layout = layoutColumn([controller], 375, 68);
    const tops = layout.nodes.map(({y}) => y - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2);

    expect(tops).toEqual([0, 68 + 22, 2 * (68 + 22)]);
    expect(layout.height).toBe(3 * 68 + 2 * 22);
    expect(layoutColumn([controller], 375, 68, DEFAULT_LAYOUT_CONFIG, 44).height).toBe(3 * 68 + 2 * 44);
  });

  it('narrows the step of a deep chain to fit 264 px, down to 8 px', () => {
    const ids = Array.from({length: 12}, (_, index) => `n${index}`);
    const five = layoutColumn([chain(ids.slice(0, 5))], 264, height);
    const twelve = layoutColumn([chain(ids)], 264, height);

    expect(five.nodes.map(left)).toEqual([0, 17, 34, 51, 68]);
    expect(five.width).toBe(264 - 16);
    expect(twelve.nodes.map(left).slice(0, 3)).toEqual([0, 8, 16]);
    // Wider than the map: the view scales this one down.
    expect(twelve.width).toBe(11 * 8 + DEFAULT_LAYOUT_CONFIG.nodeWidth);
  });

  it('lays out nothing for no nodes', () => {
    expect(layoutColumn([], 375, height)).toEqual({nodes: [], edges: [], width: 180, height: 0, rowShifts: new Map()});
  });
});
