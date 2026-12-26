import {describe, expect, it} from 'vitest';
import {normalizeMembers} from '../../api/normalize';
import {loadFixture} from '../../fixtures/load';
import {buildMap} from '../../domain/mws/map-builder';
import type {ControllerInfo, MwsNode} from '../../domain/mws/mws.types';
import {edgeLabelPosition, effectivePosition, nodeBodyHeight} from './graph-rendering';
import {
  DEFAULT_LAYOUT_CONFIG,
  type GraphLayout,
  type PositionedNode,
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

function labelBox(position: {x: number; y: number}): Box {
  const label = edgeLabelPosition(position);

  return {left: label.x, top: label.y - 16, right: label.x + 120, bottom: label.y};
}

function intersects(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function assertNoOverlaps(
  layout: GraphLayout,
  heightOf: (node: MwsNode) => number,
  manual: ReadonlyMap<string, {x: number; y: number}> = new Map(),
): void {
  const positionOf = (node: PositionedNode): {x: number; y: number} =>
    effectivePosition(node, manual, new Map(), layout.rowShifts.get(node.rowY) ?? 0);
  const cards = layout.nodes.map((node) => ({
    id: node.node.id,
    box: cardBox({...node, ...positionOf(node)}, heightOf(node.node)),
  }));
  const labels = layout.edges.map((edge) => ({
    left: edge.source.node.id,
    target: edge.target.node.id,
    box: labelBox(positionOf(edge.target)),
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
    const roots = buildMap(normalizeMembers(loadFixture('show-mws-member.json')), [], CONTROLLER);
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
      normalizeMembers([...loadFixture<object[]>('show-mws-member.json'), offline]),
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
    {parts: 'all three', hasStatus: true, loadLines: 3},
    {parts: 'name only', hasStatus: false, loadLines: 0},
    {parts: 'name and clients', hasStatus: true, loadLines: 0},
    {parts: 'name and load', hasStatus: false, loadLines: 2},
  ])('keeps $parts cards clear of cards and link labels', ({hasStatus, loadLines}) => {
    const root = chain(['root', 'one', 'two', 'three', 'four', 'five']);
    const height = nodeBodyHeight(hasStatus, loadLines);
    const layout = layoutForest([root], DEFAULT_LAYOUT_CONFIG, () => height);

    assertNoOverlaps(layout, () => height);
  });

  it('gives each row the height of its tallest card before shifting the next row', () => {
    const root = makeNode('root');
    const tall = makeNode('tall');
    const short = makeNode('short');
    const deep = makeNode('deep');
    const deepest = makeNode('deepest');

    link(root, tall);
    link(root, short);
    link(tall, deep);
    link(deep, deepest);

    const heights = new Map([
      ['root', nodeBodyHeight(false, 0)],
      ['tall', nodeBodyHeight(true, 3)],
      ['short', nodeBodyHeight(false, 0)],
      ['deep', nodeBodyHeight(false, 2)],
      ['deepest', nodeBodyHeight(false, 0)],
    ]);
    const heightOf = (node: MwsNode): number => heights.get(node.id) ?? nodeBodyHeight(false, 0);
    const layout = layoutForest([root], DEFAULT_LAYOUT_CONFIG, heightOf);
    const byId = new Map(layout.nodes.map((positioned) => [positioned.node.id, positioned]));

    assertNoOverlaps(layout, heightOf);

    const rowY = (id: string): number => byId.get(id)?.y ?? Number.NaN;

    expect(rowY('tall')).toBe(rowY('root') + 120);
    expect(rowY('deep')).toBe(rowY('tall') + 176);
    expect(rowY('deepest')).toBe(rowY('deep') + 140);
    expect([...layout.rowShifts.values()]).toEqual([0, 8, 72, 100]);
    expect(layout.height).toBe(Math.max(
      ...layout.nodes.map((positioned) =>
        positioned.y - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 + heightOf(positioned.node)
      ),
    ));
  });

  it('keeps a saved sideways position on its row while taller rows grow', () => {
    const root = chain(['root', 'one', 'two', 'three']);
    const before = layoutForest([root], DEFAULT_LAYOUT_CONFIG, () => nodeBodyHeight(true, 0));
    const savedNode = before.nodes.find((positioned) => positioned.node.id === 'one');

    if (savedNode === undefined) {
      throw new Error('saved node missing from the first layout');
    }

    const manual = new Map([['one', {x: savedNode.x + 20, y: savedNode.rowY}]]);
    const after = layoutForest(
      [root],
      DEFAULT_LAYOUT_CONFIG,
      (node) => nodeBodyHeight(true, node.id === 'one' ? 3 : 2),
    );
    const positioned = after.nodes.find((entry) => entry.node.id === 'one');

    if (positioned === undefined) {
      throw new Error('saved node missing from the second layout');
    }

    const rendered = effectivePosition(positioned, manual, new Map(), after.rowShifts.get(positioned.rowY) ?? 0);

    expect(rendered.x).toBe(savedNode.x + 20);
    expect(rendered.y).toBe(positioned.y);
    assertNoOverlaps(after, (node) => nodeBodyHeight(true, node.id === 'one' ? 3 : 2), manual);
  });

  it('handles an empty forest', () => {
    expect(layoutForest([])).toEqual({nodes: [], edges: [], width: 0, height: 0, rowShifts: new Map()});
  });

  it('signatures only include sorted node-to-parent relationships', () => {
    const roots = buildMap(normalizeMembers(loadFixture('show-mws-member.json')), [], CONTROLLER);
    const copy = buildMap(normalizeMembers(loadFixture('show-mws-member.json')), [], CONTROLLER);

    copy[0].children[0].node.name = 'Changed metric snapshot';

    expect(topologySignature(roots)).toBe(topologySignature(copy));
    expect(topologySignature(roots)).toContain('02:7d:4a:91:c3:21>02:7d:4a:91:c3:10');
  });
});
