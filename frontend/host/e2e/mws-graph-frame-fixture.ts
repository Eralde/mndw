import '@mndw/sdk/tokens.css';
import {layoutConfigFor} from '../../../plugins/builtin/mws-page/src/components/mws-graph/graph-layout';
import {
  NODE_TEXT_INSET,
  nodeBodyHeight,
  nodeIconBox,
  nodeLineY,
  nodeNameY,
} from '../../../plugins/builtin/mws-page/src/components/mws-graph/node-card-geometry';
import graphStyles from '../../../plugins/builtin/mws-page/src/components/mws-graph/mws-graph-svg.scss?inline';

const NS = 'http://www.w3.org/2000/svg';
const CASES = [
  ['online', 'node'],
  ['offline', 'node offline'],
  ['offline-selected', 'node offline selected'],
  ['offline-on-path', 'node offline on-path'],
  ['load-high', 'node load-high'],
  ['controller', 'node controller'],
] as const;
const BLOCK_GAP = 24;
const LOAD_SLOTS = 2;
const query = new URLSearchParams(location.search);
// The text size of the page: the text of a block is in rem and its geometry is multiplied with the same factor.
const scale = Number(query.get('scale') ?? '1');
// The width the map draws a block with at this text size.
const BLOCK_WIDTH = layoutConfigFor(scale).nodeWidth;
const TEXT_LEFT = -BLOCK_WIDTH / 2 + NODE_TEXT_INSET;

document.documentElement.dataset.theme = query.get('theme') ?? 'light';
document.documentElement.style.fontSize = `${16 * scale}px`;

const style = document.createElement('style');

style.textContent = graphStyles;

document.head.append(style);

// The attributes as `name=value;name=value`, which keeps the names of the geometry out of the identifier rules.
const svgElement = <K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: string,
  text?: string,
): SVGElementTagNameMap[K] => {
  const element = document.createElementNS(NS, tag);

  for (const pair of attributes.split(';')) {
    const at = pair.indexOf('=');

    element.setAttribute(pair.slice(0, at), pair.slice(at + 1));
  }

  if (text !== undefined) {
    element.textContent = text;
  }

  return element;
};

// The elements and classes that the graph draws for a node (`mws-graph.component.ts`), in the page wrapper of the
// plugin, so that the rules of the global sheet apply as they do on the page.
const root = document.createElement('div');
const height = nodeBodyHeight(LOAD_SLOTS, scale);
const svg = svgElement(
  'svg',
  `class=mws-graph;width=${CASES.length * (BLOCK_WIDTH + BLOCK_GAP) + BLOCK_GAP};height=${height + 60 * scale}`,
);

root.className = 'mws-page';

CASES.forEach(([id, className], index) => {
  const offline = className.includes('offline');
  const left = BLOCK_GAP + index * (BLOCK_WIDTH + BLOCK_GAP);
  const node = svgElement(
    'g',
    `class=${className};data-case=${id};transform=translate(${left + BLOCK_WIDTH / 2} ${30 * scale})`,
  );
  const icon = nodeIconBox(0, BLOCK_WIDTH, scale);

  node.append(
    svgElement(
      'rect',
      `class=selection-ring;x=${-BLOCK_WIDTH / 2 - 5};y=-5;width=${BLOCK_WIDTH + 10};height=${height + 10};rx=11`,
    ),
    svgElement('rect', `class=node-body;x=${-BLOCK_WIDTH / 2};y=0;width=${BLOCK_WIDTH};height=${height};rx=6`),
    svgElement('text', 'class=controller-badge;text-anchor=middle;y=-6', id === 'controller' ? '(controller)' : ''),
    svgElement('text', `class=name;x=${TEXT_LEFT};y=${nodeNameY(scale)}`, 'Kitchen'),
    svgElement(
      'text',
      `class=client-count status-line;x=${TEXT_LEFT};y=${nodeLineY(0, scale)}`,
      offline ? 'Offline' : '3 clients',
    ),
    svgElement(
      'svg',
      `class=node-icon;x=${icon.x};y=${icon.y};width=${icon.size};height=${icon.size};style=color: var(--mndw-warning)`,
    ),
  );

  if (!offline) {
    node.append(
      svgElement('text', `class=load-line;x=${TEXT_LEFT};y=${nodeLineY(1, scale)}`, '2,4 ГГц: 100%'),
      svgElement('text', `class=load-line;x=${TEXT_LEFT};y=${nodeLineY(2, scale)}`, '5 ГГц: 100%'),
    );
  }

  svg.append(node);
});

root.append(svg);
document.getElementById('host')?.append(root);
