import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const themeCss = readFileSync(resolve(repoRoot, 'docs/plugin-author/.vitepress/theme/custom.css'), 'utf8');

describe('site colors', () => {
  it('come from the tokens of mndw, with no hex or rgb value of their own', () => {
    const withoutComments = themeCss.replace(/\/\*[\s\S]*?\*\//gu, '');

    expect(withoutComments.match(/#[\da-f]{3,8}\b|\brgba?\(|\bhsla?\(/giu) ?? []).toEqual([]);
  });
});
