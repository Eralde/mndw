import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {pluginManifestSchema} from '@mndw/sdk-internal/manifest-schema';
import {describe, expect, it} from 'vitest';

import {type FencedBlock, readFencedBlocks} from './markdown-blocks.js';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const page = 'docs/plugin-author/guides/history.md';
const markdown = readFileSync(resolve(repoRoot, page), 'utf8');
const lines = markdown.split('\n');

/** The fenced block that follows a `<!-- history-guide: name -->` line. */
function markedBlock(name: string): FencedBlock {
  const matches = readFencedBlocks(page, markdown).filter((block) => {
    let index = block.line - 2;

    while (index >= 0 && (lines[index] ?? '').trim() === '') {
      index -= 1;
    }

    return (lines[index] ?? '').trim() === `<!-- history-guide: ${name} -->`;
  });

  expect(matches, `one block marked history-guide: ${name}`).toHaveLength(1);

  return matches[0];
}

describe('the history guide', () => {
  it('declares a manifest that the manifest schema accepts', () => {
    const manifest = JSON.parse(markedBlock('manifest').code) as unknown;
    const result = pluginManifestSchema.safeParse(manifest);

    expect(result.error?.issues ?? []).toEqual([]);
    expect(result.success).toBe(true);
  });

  it('shows a keyed counter series that the manifest schema accepts next to the others', () => {
    const manifest = JSON.parse(markedBlock('manifest').code) as {history: {series: unknown[]}};
    const traffic = JSON.parse(markedBlock('traffic-series').code) as unknown;
    const result = pluginManifestSchema.safeParse({
      ...manifest,
      history: {series: [...manifest.history.series, traffic]},
    });

    expect(result.error?.issues ?? []).toEqual([]);
    expect(result.success).toBe(true);
  });

  it('has one TypeScript page that is type-checked with the other snippets', () => {
    const block = markedBlock('page');

    expect(block.lang).toBe('ts');
    expect(block.directive).toBeUndefined();
  });
});
