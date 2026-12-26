import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {angularLinkerEsbuildPlugin, linkAngularSource, needsAngularLinking} from './linker.ts';

const PARTIAL_SERVICE = `import * as i0 from '@angular/core';
export class Service {}
Service.ɵfac = i0.ɵɵngDeclareFactory({
  minVersion: '12.0.0',
  version: '21.2.18',
  ngImport: i0,
  type: Service,
  deps: [],
  target: i0.ɵɵFactoryTarget.Injectable,
});
`;
const PLAIN_MODULE = 'export const answer = 42;\n';

let directory: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'mndw-angular-linker-'));
});

afterAll(() => {
  rmSync(directory, {recursive: true, force: true});
});

type LoadResult = {contents: string; loader: 'js'} | undefined;

async function loadThroughPlugin(file: string): Promise<LoadResult> {
  let onLoad: ((args: {path: string}) => Promise<LoadResult>) | undefined;

  angularLinkerEsbuildPlugin().setup({
    onLoad(_options, callback) {
      onLoad = callback;
    },
  });

  if (onLoad === undefined) {
    throw new Error('The linker plugin registered no onLoad callback');
  }

  return onLoad({path: file});
}

describe('Angular linker', () => {
  it('finishes a partial declaration so nothing is left for the browser to compile', async () => {
    const linked = await linkAngularSource(PARTIAL_SERVICE, join(directory, 'service.mjs'));

    expect(needsAngularLinking(PARTIAL_SERVICE)).toBe(true);
    expect(linked).not.toContain('ɵɵngDeclare');
    expect(linked).toContain('function Service_Factory');
  });

  it('leaves a file without partial declarations to esbuild', async () => {
    const file = join(directory, 'plain.mjs');

    writeFileSync(file, PLAIN_MODULE);

    expect(await linkAngularSource(PLAIN_MODULE, file)).toBe(PLAIN_MODULE);
    expect(await loadThroughPlugin(file)).toBeUndefined();
  });

  it('links a partial file through the esbuild plugin', async () => {
    const file = join(directory, 'partial.mjs');

    writeFileSync(file, PARTIAL_SERVICE);

    const loaded = await loadThroughPlugin(file);

    expect(loaded?.loader).toBe('js');
    expect(loaded?.contents).not.toContain('ɵɵngDeclare');
  });
});
