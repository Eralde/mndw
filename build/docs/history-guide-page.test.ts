// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {runInThisContext} from 'node:vm';
import * as sdk from '@mndw/sdk';
import {type TestGaugeBucket, createTestPluginContext} from '@mndw/sdk/testing';
import ts from 'typescript';
import {expect, it, vi} from 'vitest';

import {readFencedBlocks} from './markdown-blocks.js';

const repoRoot = resolve(__dirname, '../..');
const page = 'docs/plugin-author/guides/history.md';
const MINUTE = 60_000;
const NOW = 1_800_000_000_000;

/** The TypeScript block that follows `<!-- history-guide: page -->`, turned into a module that the test can run. */
function loadPage(): {createInstance: (container: HTMLElement, ctx: sdk.PluginContext) => sdk.PluginInstance} {
  const markdown = readFileSync(resolve(repoRoot, page), 'utf8');
  const lines = markdown.split('\n');
  const block = readFencedBlocks(page, markdown).find((candidate) => {
    return (lines[candidate.line - 2] ?? '').trim() === '<!-- history-guide: page -->';
  });

  expect(block, 'the page block of the history guide').toBeDefined();

  const output = ts.transpileModule(
    block?.code ?? '',
    {
      compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
    },
  ).outputText;
  const module = {exports: {} as Record<string, unknown>};
  const load = runInThisContext(`(function (exports, require, module) {${output}\n})`) as (
    exports: unknown,
    require: (id: string) => unknown,
    module: unknown,
  ) => void;

  load(module.exports, (id) => (id === '@mndw/sdk' ? sdk : {}), module);

  return module.exports as ReturnType<typeof loadPage>;
}

it('draws the page of the guide from a seeded history', async () => {
  vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']});
  vi.setSystemTime(NOW);

  // The page asks for 5-minute buckets, and the fake does not roll finer buckets up to a coarser step (it rejects such
  // a query): seed those. Three buckets with answers (rtt 10, 20, 30) and one where two probes were lost (up 0, no
  // rtt). A bucket holds more than one sample, so the uptime must be weighted by `count`. Every other bucket of the
  // day is empty.
  const up = (value: number, count: number) => ({avg: value, min: value, max: value, last: value, count});
  const buckets: TestGaugeBucket[] = [
    {timeMs: NOW - 25 * MINUTE, step: '5m', values: {up: up(1, 5), rtt: 10}},
    {timeMs: NOW - 20 * MINUTE, step: '5m', values: {up: up(1, 1), rtt: 20}},
    {timeMs: NOW - 15 * MINUTE, step: '5m', values: {up: up(0, 2)}},
    {timeMs: NOW - 10 * MINUTE, step: '5m', values: {up: up(1, 1), rtt: 30}},
  ];
  const fixture = createTestPluginContext({
    history: {
      series: {
        wan: {kind: 'gauge', step: '1m', fields: ['up', 'rtt'], buckets},
        outages: {
          kind: 'event',
          types: ['down', 'up'],
          events: [{timeMs: NOW - 15 * MINUTE, type: 'down'}, {timeMs: NOW - 10 * MINUTE, type: 'up'}],
        },
      },
    },
  });
  const container = document.createElement('div');
  const instance = loadPage().createInstance(container, fixture.context);

  await vi.advanceTimersByTimeAsync(10);

  // 7 of the 9 probes answered. The mean of the four averages would be 75 %; the buckets with no probe do not count.
  expect(container.querySelector('p')?.textContent).toBe('Up 77.8 % of the last 24 hours.');

  // A lost probe is a gap in the line, not a zero, and so is a bucket without a probe.
  const chart = container.querySelector('mndw-line-chart') as unknown as {series: {data: {value: number}[]}[]};
  const values = chart.series[0]?.data.map((point) => point.value) ?? [];

  expect(values.filter((value) => Number.isFinite(value))).toEqual([10, 20, 30]);
  expect(values.some((value) => value === 0)).toBe(false);
  expect(values.some((value) => Number.isNaN(value))).toBe(true);

  // Both events are listed.
  const items = [...container.querySelectorAll('li')].map((item) => item.textContent ?? '');

  expect(items).toHaveLength(2);
  expect(items.some((text) => text.endsWith(': down'))).toBe(true);
  expect(items.some((text) => text.endsWith(': up'))).toBe(true);

  await instance.unmount();
  vi.useRealTimers();
});
