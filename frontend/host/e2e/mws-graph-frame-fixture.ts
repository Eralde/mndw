import '@mndw/sdk/tokens.css';
import graphStyles from '../../../plugins/builtin/mws-page/src/components/mws-graph/mws-graph-svg.scss?inline';

const NS = 'http://www.w3.org/2000/svg';
const CASES = [
  ['online', 'node'],
  ['offline', 'node offline'],
  ['offline-selected', 'node offline selected'],
  ['offline-on-path', 'node offline on-path'],
  ['load-high', 'node load-high'],
] as const;

document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') ?? 'light';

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
const svg = svgElement('svg', 'class=mws-graph;width=900;height=160');

root.className = 'mws-page';

CASES.forEach(([id, className], index) => {
  const node = svgElement('g', `class=${className};data-case=${id};transform=translate(${100 + index * 170} 80)`);

  node.append(
    svgElement('rect', 'class=selection-ring;x=-75;y=-45;width=150;height=90;rx=11'),
    svgElement('rect', 'class=node-body;x=-70;y=-40;width=140;height=80;rx=6'),
    svgElement('text', 'class=name;x=-60;y=-15', 'Kitchen'),
    svgElement('text', 'class=model;x=-60;y=3', 'Hopper'),
    svgElement('text', 'class=status-line;x=-60;y=21', 'Offline'),
    svgElement('svg', 'class=node-icon;x=44;y=-36;width=16;height=16;style=color: var(--mndw-warning)'),
  );
  svg.append(node);
});

root.append(svg);
document.getElementById('host')?.append(root);
