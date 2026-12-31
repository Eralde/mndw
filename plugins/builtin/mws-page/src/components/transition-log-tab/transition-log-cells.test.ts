import {describe, expect, it} from 'vitest';
import type {TransitionLogEntry} from '../../domain/transition-log/transition-log.types';
import {twoLineCell} from './transition-log-cells';

const row = (client: string): TransitionLogEntry => ({
  timestamp: 1,
  client,
  from: null,
  to: null,
  band: null,
  segment: null,
  eventType: 'connected',
  id: '1',
});

describe('two-line cell', () => {
  it('writes both lines on mount and rewrites them when the row changes', () => {
    const renderer = twoLineCell((entry) => ({first: entry.client, second: `${entry.client} below`}))();
    const node = document.createElement('td');
    const context = {node, row: row('Laptop'), value: null, colId: 'client'};

    renderer.mount(context);
    expect(node.children[0]?.textContent).toBe('Laptop');
    expect(node.children[1]?.textContent).toBe('Laptop below');

    renderer.update({...context, row: row('Phone')});
    expect(node.children).toHaveLength(2);
    expect(node.children[0]?.textContent).toBe('Phone');
    expect(node.children[1]?.textContent).toBe('Phone below');
  });

  it('hides the visible second line from a screen reader only while a spoken line replaces it', () => {
    const renderer = twoLineCell((entry) => ({
      first: entry.client,
      second: 'A → B',
      ...(entry.client === 'Laptop' ? {secondSpoken: 'from A to B'} : {}),
    }))();
    const node = document.createElement('td');
    const context = {node, row: row('Laptop'), value: null, colId: 'client'};

    renderer.mount(context);

    const [shown, spoken] = [...(node.children[1]?.children ?? [])];

    expect(shown?.getAttribute('aria-hidden')).toBe('true');
    expect(spoken?.textContent).toBe('from A to B');

    renderer.update({...context, row: row('Phone')});
    expect(shown?.hasAttribute('aria-hidden')).toBe(false);
    expect(spoken?.textContent).toBe('');
  });
});
