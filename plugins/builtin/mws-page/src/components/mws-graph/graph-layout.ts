import {coordGreedy, decrossOpt, decrossTwoLayer, graphStratify, layeringLongestPath, sugiyama} from 'd3-dag';
import type {MwsNode} from '../../domain/mws/mws.types';

export interface GraphLayoutConfig {
  nodeWidth: number;
  nodeHeight: number;
  nodePadding: number;
  treeSpacing: number;
}

export type NodeHeight = (node: MwsNode) => number;

export const DEFAULT_LAYOUT_CONFIG: GraphLayoutConfig = {
  nodeWidth: 180,
  nodeHeight: 64,
  nodePadding: 24,
  treeSpacing: 120,
};

/** Extra vertical space per row so tall cards and rings clear the next row's link labels. */
export const NODE_ROW_CLEARANCE = 8;

export interface PositionedNode {
  node: MwsNode;
  x: number;
  y: number;
  /** Unshifted row centre, used to look up the saved-position row shift. */
  rowY: number;
}

export interface PositionedEdge {
  source: PositionedNode;
  target: PositionedNode;
}

export const DECROSS_OPT_MAX_NODES = 24;

export interface GraphLayout {
  nodes: PositionedNode[];
  edges: PositionedEdge[];
  width: number;
  height: number;
  /** Row shift keyed by the unshifted row centre. */
  rowShifts: ReadonlyMap<number, number>;
}

interface StratumDatum {
  id: string;
  parentIds: string[];
  node: MwsNode;
}

function flatten(root: MwsNode): StratumDatum[] {
  const result: StratumDatum[] = [];
  const visit = (node: MwsNode, parentId: string | null): void => {
    result.push({id: node.id, parentIds: parentId === null ? [] : [parentId], node});

    for (const link of node.children) {
      visit(link.node, node.id);
    }
  };

  visit(root, null);

  return result;
}

export function topologySignature(roots: MwsNode[]): string {
  const entries: string[] = [];

  const visit = (node: MwsNode): void => {
    entries.push(`${node.id}>${node.parent?.node.id ?? ''}`);

    for (const child of node.children) {
      visit(child.node);
    }
  };

  for (const root of roots) {
    visit(root);
  }

  return entries.sort().join('\n');
}

export function layoutForest(
  roots: MwsNode[],
  config: GraphLayoutConfig = DEFAULT_LAYOUT_CONFIG,
  nodeHeightOf: NodeHeight = () => config.nodeHeight,
): GraphLayout {
  if (roots.length === 0) {
    return {nodes: [], edges: [], width: 0, height: 0, rowShifts: new Map()};
  }

  const trees = roots.map(flatten).sort((a, b) => b.length - a.length);
  const largestTree = trees[0];
  const ordered: StratumDatum[][] = [];

  for (const tree of trees) {
    if (ordered.length % 2 === 0) {
      ordered.push(tree);
    } else {
      ordered.unshift(tree);
    }
  }

  const nodes: PositionedNode[] = [];
  const edges: PositionedEdge[] = [];
  let offsetX = 0;

  for (const data of ordered) {
    const dag = graphStratify()(data);
    const decrosser = data.length <= DECROSS_OPT_MAX_NODES ? decrossOpt() : decrossTwoLayer();
    const layout = sugiyama()
      .layering(layeringLongestPath())
      .decross(decrosser)
      .coord(coordGreedy())
      .nodeSize([config.nodeWidth + config.nodePadding, config.nodeHeight + config.nodePadding])
      .gap([config.nodePadding, config.nodePadding]);
    const {width} = layout(dag);
    const positioned = new Map<string, PositionedNode>();

    for (const dagNode of dag.nodes()) {
      const datum = dagNode.data;
      const entry: PositionedNode = {
        node: datum.node,
        x: offsetX + dagNode.x,
        y: dagNode.y,
        rowY: dagNode.y,
      };

      positioned.set(datum.id, entry);
      nodes.push(entry);
    }

    for (const entry of positioned.values()) {
      const parentLink = entry.node.parent;

      if (parentLink === null) {
        continue;
      }

      const source = positioned.get(parentLink.node.id);

      if (source !== undefined) {
        edges.push({source, target: entry});
      }
    }

    offsetX += width + config.treeSpacing;
  }

  const rowHeights = new Map<number, number>();

  for (const positioned of nodes) {
    rowHeights.set(positioned.y, Math.max(rowHeights.get(positioned.y) ?? 0, nodeHeightOf(positioned.node)));
  }

  const rows = [...rowHeights.keys()].sort((a, b) => a - b);
  const rowShift = new Map<number, number>();
  let shift = 0;

  for (let index = 0; index < rows.length; index += 1) {
    if (index > 0) {
      const previousRow = rows[index - 1];
      const previousHeight = rowHeights.get(previousRow) ?? config.nodeHeight;

      shift += Math.max(0, previousHeight - config.nodeHeight) + NODE_ROW_CLEARANCE;
    }

    rowShift.set(rows[index], shift);
  }

  for (const positioned of nodes) {
    positioned.y += rowShift.get(positioned.rowY) ?? 0;
  }

  const height = Math.max(
    ...nodes.map((positioned) => positioned.y - config.nodeHeight / 2 + nodeHeightOf(positioned.node)),
  );

  const baseWidth = Math.max(0, offsetX - config.treeSpacing);
  const largestIds = new Set(largestTree.map((datum) => datum.id));
  const largestNodes = nodes.filter((positioned) => largestIds.has(positioned.node.id));
  const largestCenter = (Math.min(...largestNodes.map((positioned) => positioned.x))
    + Math.max(...largestNodes.map((positioned) => positioned.x))) / 2;
  const contentMax = Math.max(...nodes.map((positioned) => positioned.x));
  const width = Math.max(baseWidth, contentMax, 2 * largestCenter, 2 * (contentMax - largestCenter));
  const centerShift = width / 2 - largestCenter;

  for (const positioned of nodes) {
    positioned.x += centerShift;
  }

  return {nodes, edges, width, height, rowShifts: rowShift};
}

/** Map width under which the levels no longer fit side by side and the map is drawn as a column. */
export const COLUMN_MAX_WIDTH = 640;
/** Space left and right of the column, in pixels at scale 1. */
export const COLUMN_MARGIN = 8;
const COLUMN_GAP = 22;
const COLUMN_STEP_MAX = 28;
const COLUMN_STEP_MIN = 8;

/**
 * One block under the other, every child a step to the right of its parent: for a map too narrow to draw the
 * levels side by side. The step shrinks for a deep chain, down to a minimum; the view scales the rest to fit.
 */
export function layoutColumn(
  roots: MwsNode[],
  width: number,
  nodeHeightOf: NodeHeight,
  config: GraphLayoutConfig = DEFAULT_LAYOUT_CONFIG,
): GraphLayout {
  const {nodeWidth, nodeHeight} = config;
  const depthOf = (node: MwsNode): number => 1 + Math.max(0, ...node.children.map((child) => depthOf(child.node)));
  const levels = Math.max(1, ...roots.map(depthOf));
  const room = width - COLUMN_MARGIN * 2 - nodeWidth;
  const step = levels === 1 ? 0 : Math.max(COLUMN_STEP_MIN, Math.min(COLUMN_STEP_MAX, room / (levels - 1)));
  const nodes: PositionedNode[] = [];
  const edges: PositionedEdge[] = [];
  let top = 0;

  const visit = (node: MwsNode, level: number, parent: PositionedNode | null): void => {
    const y = top + nodeHeight / 2;
    const entry: PositionedNode = {node, x: level * step + nodeWidth / 2, y, rowY: y};

    nodes.push(entry);

    if (parent !== null) {
      edges.push({source: parent, target: entry});
    }

    top += nodeHeightOf(node) + COLUMN_GAP;

    for (const child of node.children) {
      visit(child.node, level + 1, entry);
    }
  };

  // The controller comes first; an extender with no known parent starts a column of its own after it.
  for (const root of [...roots].sort((a, b) => Number(b.isController) - Number(a.isController))) {
    visit(root, 0, null);
  }

  return {
    nodes,
    edges,
    width: (levels - 1) * step + nodeWidth,
    height: Math.max(0, top - COLUMN_GAP),
    rowShifts: new Map(),
  };
}
