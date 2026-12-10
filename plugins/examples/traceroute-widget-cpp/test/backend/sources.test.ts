import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';

import {describe, expect, it} from 'vitest';

const BACKEND = path.join(process.cwd(), 'backend', 'src');
const FORBIDDEN_HEADERS = [
  /<iostream>/,
  /<sstream>/,
  /<sys\/socket\.h>/,
  /<netinet\/[^>]+>/,
  /<thread>/,
  /<pthread\.h>/,
  /<signal\.h>/,
  /<spawn\.h>/,
] as const;
const FORBIDDEN_CALLS = /\b(?:fork|exec[A-Za-z0-9_]*|popen|system)\s*\(/;

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory, {withFileTypes: true})
    .flatMap((entry) => {
      const file = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        return sourceFiles(file);
      }

      return entry.isFile() && /\.(?:cpp|hpp)$/.test(entry.name) ? [file] : [];
    })
    .sort();

describe('the C++ backend keeps its binary small and uses the host wrapper', () => {
  it('avoids stream headers, direct sockets, threads, and subprocess launches', () => {
    const sources = sourceFiles(BACKEND);

    expect(sources.map((source) => path.basename(source))).toContain('main.cpp');
    expect(sources.length).toBeGreaterThan(0);

    for (const file of sources) {
      const source = readFileSync(file, 'utf8');

      for (const header of FORBIDDEN_HEADERS) {
        expect(source, `${path.basename(file)} uses a forbidden system header ${header}`).not.toMatch(header);
      }

      expect(source, `${path.basename(file)} launches a process directly`).not.toMatch(FORBIDDEN_CALLS);
    }
  });
});
