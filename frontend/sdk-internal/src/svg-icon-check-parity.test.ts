import {closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {it} from 'vitest';

import {checkSvgIcon} from './svg-icon-check.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const FIXTURE_DIRECTORY = resolve(ROOT, 'contracts/mgmt/fixtures/menu-svg');
const DEFAULT_SEED = 0x5eed09;
const DEFAULT_CASE_COUNT = 200_000;
const GO_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 150_000;
const SVG_ROOT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">';
const VALID_SVG = `${SVG_ROOT}<path d="M0 0"/></svg>`;

const DECLARATIONS = [
  '<?xml version="1.0"?>',
  '<?xml version=\'1.0\' encoding="UTF-8" standalone=\'no\'?>',
  '<?xml version = "1.0"\n encoding=\'utf-8\' ?>',
];

const TOKENS = [
  '<',
  '>',
  '/',
  '"',
  '\'',
  '=',
  ' ',
  '\t',
  '\n',
  '\r',
  '&',
  '&#x41;',
  '&#xd800;',
  '&#0;',
  '&amp;',
  '&lt;',
  ':',
  'xmlns:a="urn:x"',
  'xmlns="http://www.w3.org/2000/svg"',
  'xmlns=""',
  'a:',
  '<!--',
  '-->',
  '--',
  '-',
  '<![CDATA[',
  ']]>',
  '<!DOCTYPE svg>',
  '<!>',
  '<?a b?>',
  '?>',
  '<?xml',
  '<g>',
  '</g>',
  '<g/>',
  '<title>',
  '</title>',
  '<mask>',
  '</mask>',
  'url(#a)',
  'url(',
  '(',
  ')',
  '\\',
  'on',
  'href="#a"',
  'href="x"',
  'viewBox="0 0 1 1"',
  'id="a"',
  'fill="red"',
  '0',
  '1.0',
  '2.0',
  'utf-8',
  'yes',
  'version',
  'encoding',
  'standalone',
  'xml',
  'xml:',
  'xlink:',
  '\u00a0',
  '\u0130',
  '\u0131',
  '\u00b7',
  '\ufeff',
  '\u2028',
  '\u0085',
  '\u000b',
  '\ufffe',
  'é',
  'я',
  '𝒳',
  '\u0000',
].map((token) => Buffer.from(token, 'utf8')).concat([Buffer.from([0xff])]);

interface CuratedCase {
  name: string;
  source: Buffer;
}

const structureCases = (): CuratedCase[] => {
  return [
    {
      name: 'decl-nbsp',
      source: Buffer.from(`<?xml version="1.0"\u00a0standalone="no"?>${VALID_SVG}`, 'utf8'),
    },
    {
      name: 'unicode-prefix',
      source: Buffer.from(`${SVG_ROOT}<g xmlns:\u0131a="urn:x"/><path d="M0 0"/></svg>`, 'utf8'),
    },
    {
      name: 'unicode-prefix-part',
      source: Buffer.from(`${SVG_ROOT}<g xmlns:a\u00b7="urn:x"/><path d="M0 0"/></svg>`, 'utf8'),
    },
    {
      name: 'comment-lt',
      source: Buffer.from(`${SVG_ROOT}<!-- a < b --><path d="M0 0"/></svg>`, 'utf8'),
    },
    {
      name: 'end-prefix-alias',
      source: Buffer.from(`${SVG_ROOT}<a:g xmlns:a="http://www.w3.org/2000/svg"></g></svg>`, 'utf8'),
    },
    {
      name: 'name-nbsp',
      source: Buffer.from(`${SVG_ROOT}<g\u00a0id="a"/></svg>`, 'utf8'),
    },
    {
      name: 'unclosed-root',
      source: Buffer.from(`${SVG_ROOT}<path d="M0 0"/>`, 'utf8'),
    },
    {
      name: 'comment-double-dash',
      source: Buffer.from(`${SVG_ROOT}<!-- a -- b --><path d="M0 0"/></svg>`, 'utf8'),
    },
    {
      name: 'namespace-nbsp',
      source: Buffer.from(`${SVG_ROOT}<g xmlns:\u00aaa="urn:x"/></svg>`, 'utf8'),
    },
  ];
};

const characterCases = (): CuratedCase[] => {
  return [
    {
      name: 'script-nel',
      source: Buffer.from(`${SVG_ROOT}<g fill="java\u0085script:a"/></svg>`, 'utf8'),
    },
    {
      name: 'digit-prefix',
      source: Buffer.from(`${SVG_ROOT}<1:g xmlns:1="http://www.w3.org/2000/svg"></1:g></svg>`, 'utf8'),
    },
    {
      name: 'form-feed-space',
      source: Buffer.from(`${SVG_ROOT}<g\fid="a"/></svg>`, 'utf8'),
    },
    {
      name: 'decl-11',
      source: Buffer.from(`<?xml version="1.1"?>${VALID_SVG}`, 'utf8'),
    },
    {
      name: 'decl-standalone',
      source: Buffer.from(`<?xml version="1.0" standalone="maybe"?>${VALID_SVG}`, 'utf8'),
    },
    {
      name: 'go-space-feff',
      source: Buffer.from(`${SVG_ROOT}<path fill="java\ufeffscript:a"/></svg>`, 'utf8'),
    },
    {
      name: 'char-08',
      source: Buffer.from(`${SVG_ROOT}<title>&#x8;</title></svg>`, 'utf8'),
    },
    {
      name: 'char-0c',
      source: Buffer.from(`${SVG_ROOT}<title>&#xc;</title></svg>`, 'utf8'),
    },
    {
      name: 'char-0e',
      source: Buffer.from(`${SVG_ROOT}<title>&#xe;</title></svg>`, 'utf8'),
    },
    {
      name: 'char-1f',
      source: Buffer.from(`${SVG_ROOT}<title>&#x1f;</title></svg>`, 'utf8'),
    },
    {
      name: 'entity-copy',
      source: Buffer.from(`${SVG_ROOT}<title>&copy;</title></svg>`, 'utf8'),
    },
    {
      name: 'ref-plus',
      source: Buffer.from(`${SVG_ROOT}<title>&#+65;</title></svg>`, 'utf8'),
    },
  ];
};

const curatedCases = (): CuratedCase[] => {
  return [...structureCases(), ...characterCases()];
};

const fixtureSources = (): Buffer[] => {
  const readSources = (kind: 'valid' | 'invalid'): Buffer[] => {
    return readdirSync(resolve(FIXTURE_DIRECTORY, kind))
      .filter((name) => name.endsWith('.svg'))
      .sort()
      .map((name) => readFileSync(resolve(FIXTURE_DIRECTORY, kind, name)))
      .filter((source) => source.length < 1500);
  };
  const validSources = readSources('valid');

  return [...validSources, ...validSources, ...readSources('invalid')];
};

const randomGenerator = (seed: number): () => number => {
  let state = seed;

  return (): number => {
    state = (state * 1664525 + 1013904223) % 4294967296;

    return Math.floor(state / 65536);
  };
};

const randomCase = (next: () => number, sources: readonly Buffer[]): Buffer => {
  let source = Buffer.from(sources[next() % sources.length] ?? Buffer.from(VALID_SVG));

  if (next() % 3 === 0) {
    const declaration = Buffer.from(DECLARATIONS[next() % DECLARATIONS.length] ?? DECLARATIONS[0] ?? '', 'utf8');

    source = Buffer.concat([declaration, source]);
  }

  const mutations = next() % 3 === 0 ? 2 : 1;

  for (let mutation = 0; mutation < mutations; mutation++) {
    const startNearRoot = next() % 2 === 0;
    const positionLimit = startNearRoot ? Math.min(70, source.length + 1) : source.length + 1;
    const position = next() % positionLimit;
    const token = TOKENS[next() % TOKENS.length] ?? Buffer.alloc(0);
    const removeLength = next() % 7;
    const end = Math.min(source.length, position + removeLength);
    const kind = next() % 3;

    if (kind === 0) {
      source = Buffer.concat([source.subarray(0, position), token, source.subarray(position)]);
    } else if (kind === 1) {
      source = Buffer.concat([source.subarray(0, position), source.subarray(end)]);
    } else {
      source = Buffer.concat([source.subarray(0, position), token, source.subarray(end)]);
    }
  }

  return source;
};

const parseNumber = (name: string, value: string | undefined, fallback: number): number => {
  const parsed = value === undefined ? fallback : Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }

  return parsed;
};

const writeCases = (filePath: string, seed: number, caseCount: number): void => {
  const sourceFiles = fixtureSources();
  const knownCases = curatedCases();

  if (caseCount < knownCases.length) {
    throw new Error(`MNDW_SVG_PARITY_COUNT must be at least ${knownCases.length}`);
  }

  const next = randomGenerator(seed);
  const descriptor = openSync(filePath, 'w');
  let pending = '';

  const flush = (): void => {
    if (pending !== '') {
      writeSync(descriptor, pending);

      pending = '';
    }
  };

  try {
    for (let index = 0; index < caseCount; index++) {
      const knownCase = knownCases[index];
      const source = knownCase?.source ?? randomCase(next, sourceFiles);
      const result = checkSvgIcon(source);
      const caseName = knownCase?.name ?? `case-${index}`;
      const encoded = source.length === 0 ? '-' : source.toString('base64');

      pending += `${caseName} ${encoded} ${result.accepted ? '1' : '0'}\n`;

      if (pending.length >= 1024 * 1024) {
        flush();
      }
    }

    flush();
  } finally {
    closeSync(descriptor);
  }
};

const runGoComparison = (filePath: string, seed: number, caseCount: number): void => {
  const reportAcceptanceShare = process.env.MNDW_SVG_PARITY_REPORT === '1';
  const result = spawnSync(
    'go',
    [
      'test',
      './internal/svgcheck',
      '-run',
      '^TestGeneratedTSParity$',
      '-count=1',
      ...(reportAcceptanceShare ? ['-v'] : []),
    ],
    {
      cwd: resolve(ROOT, 'daemon/mndwd'),
      encoding: 'utf8',
      env: {
        ...process.env,
        MNDW_SVG_CASE_FILE: filePath,
        MNDW_SVG_PARITY_SEED: String(seed),
      },
      timeout: GO_TIMEOUT_MS,
    },
  );
  const output = `${result.stdout}${result.stderr}`;
  const message = `SVG parity failed for seed ${seed} and ${caseCount} files: ${result.error?.message ?? output}`;

  if (result.status !== 0) {
    throw new Error(message);
  }

  if (reportAcceptanceShare && output.trim() !== '') {
    console.info(output.trim());
  }
};

it('matches Go acceptance for deterministic generated SVG files', () => {
  const goVersion = spawnSync('go', ['version'], {encoding: 'utf8'});

  if (goVersion.error !== undefined || goVersion.status !== 0) {
    const detail = goVersion.error?.message ?? (goVersion.stderr.trim() || 'Go toolchain unavailable');

    if (process.env.CI) {
      throw new Error(`SVG parity test requires Go in CI: ${detail}`);
    }

    console.warn(`Skipping SVG parity test: Go toolchain unavailable (${detail})`);

    return;
  }

  const seed = parseNumber('MNDW_SVG_PARITY_SEED', process.env.MNDW_SVG_PARITY_SEED, DEFAULT_SEED);
  const caseCount = parseNumber('MNDW_SVG_PARITY_COUNT', process.env.MNDW_SVG_PARITY_COUNT, DEFAULT_CASE_COUNT);

  if (seed > 0xffffffff) {
    throw new Error('MNDW_SVG_PARITY_SEED must fit in an unsigned 32-bit integer');
  }

  const casesDirectory = mkdtempSync(join(tmpdir(), 'mndw-svg-parity-'));

  try {
    const casesPath = join(casesDirectory, 'cases.txt');

    writeCases(casesPath, seed, caseCount);
    runGoComparison(casesPath, seed, caseCount);
  } finally {
    rmSync(casesDirectory, {recursive: true, force: true});
  }
}, TEST_TIMEOUT_MS);
