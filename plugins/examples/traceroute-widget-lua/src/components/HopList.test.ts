// @vitest-environment happy-dom
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, describe, expect, it} from 'vitest';
import enCatalog from '../../i18n/en.json';
import type {Hop} from '../model/trace.js';
import HopList from './HopList.svelte';

const MULTI_ADDRESS_HOP: Hop = {
  ttl: 4,
  probes: [{address: '203.0.113.7', rttMs: 8.1}, {address: '203.0.113.9', rttMs: 8.0}],
};
const SILENT_HOP: Hop = {ttl: 3, probes: [{timeout: true}, {timeout: true}]};

let app: ReturnType<typeof mount> | null = null;

function render(hops: Hop[]): HTMLElement {
  const target = document.createElement('div');

  document.body.append(target);

  app = mount(HopList, {target, props: {hops, unit: enCatalog.unit.ms}});

  flushSync();

  return target;
}

function cells(row: Element): string[] {
  return Array.from(row.querySelectorAll('.cell'), (cell) => cell.textContent?.trim() ?? '');
}

afterEach(async () => {
  if (app !== null) {
    await unmount(app);

    app = null;
  }

  document.body.innerHTML = '';
});

describe('HopList', () => {
  it('renders one row per address', () => {
    const rows = render([MULTI_ADDRESS_HOP]).querySelectorAll('.row');

    expect(rows).toHaveLength(2);
    expect(cells(rows[0])).toEqual(['4', '203.0.113.7', '8.1', 'ms']);
    expect(cells(rows[1])[0]).toBe('');
    expect(cells(rows[1]).slice(1)).toEqual(['203.0.113.9', '8.0', 'ms']);
  });

  it('renders a star for a silent hop', () => {
    const rows = render([SILENT_HOP]).querySelectorAll('.row');

    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('*');
    expect(rows[0]?.textContent).not.toContain('ms');
  });
});
