import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

import {describe, expect, it} from 'vitest';

const BACKEND = join(process.cwd(), 'backend');
const FORBIDDEN = [
  'net',
  'nativesockets',
  'asyncnet',
  'asynchttpserver',
  'httpclient',
  'selectors',
  'posix',
  'osproc',
] as const;

describe('the backend uses the framed SDK for host I/O', () => {
  it('does not import direct networking, process or signal modules', () => {
    const sources = readdirSync(BACKEND).filter((file) => file.endsWith('.nim'))
      .sort();

    expect(sources).toContain('main.nim');

    for (const file of sources) {
      const source = readFileSync(join(BACKEND, file), 'utf8');

      for (const module of FORBIDDEN) {
        expect(source, `${file} imports ${module}`).not.toMatch(
          new RegExp(`(^|[^A-Za-z0-9_])${module}([^A-Za-z0-9_]|$)`, 'm'),
        );
      }
    }
  });
});
