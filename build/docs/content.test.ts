import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {createProgram} from '../../tooling/cli/src/index.js';
import {authorDocPages, readFencedBlocks} from './markdown-blocks.js';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const removedNames = [
  'onThemeChange',
  'onPaletteChange',
  'getTokens',
  'hostInfo',
  'i18n.onChange',
  'events.subscribe',
  'onResync',
  'fetchAll',
  '@mndw/sdk/ticker',
  'new Ticker',
  '--host-device',
];
// Names that need more than a substring match. The frontend SDK's `hostInfo` context property is gone, but the Nim
// backend SDK's `backend.hostInfo()` call is current: any `hostInfo` other than that exact call is the removed name.
// The frontend's context call is gone; Lua, Nim and C++ backend event names are current.
const removedNamePatterns: Partial<Record<string, RegExp>> = {
  'hostInfo': /(?<!backend\.)hostInfo|hostInfo(?!\(\))/,
  'events.subscribe': /(?:context|ctx)\.events\.subscribe/,
};

function contributorSection(markdown: string): string {
  const heading = /^## Working in a clone of mndw\s*$/m.exec(markdown);

  if (heading === null) {
    return '';
  }

  const start = heading.index + heading[0].length;
  const nextHeading = /^## /m.exec(markdown.slice(start));

  return markdown.slice(start, nextHeading === null ? undefined : start + nextHeading.index);
}

function assertNpmOnlyCommands(page: string): void {
  const markdown = readFileSync(resolve(repoRoot, page), 'utf8');
  const exempt = contributorSection(markdown);
  const exemptStart = exempt.length > 0 ? markdown.indexOf(exempt) : -1;
  const exemptEnd = exemptStart < 0 ? -1 : exemptStart + exempt.length;
  const publicMarkdown = exempt.length > 0 ? markdown.replace(exempt, '') : markdown;

  expect(publicMarkdown, page).not.toContain('::: code-group');

  for (const block of readFencedBlocks(page, markdown)) {
    const blockStart = markdown.split('\n').slice(0, block.line - 1)
      .join('\n').length
      + (block.line > 1 ? 1 : 0);

    if (blockStart >= exemptStart && blockStart < exemptEnd) {
      continue;
    }

    expect(block.code, `${page}:${block.line}`).not.toMatch(/pnpm exec mndw|pnpm add|yarn mndw|yarn add/);
  }
}

function contentErrors(page: string, markdown: string): string[] {
  const exempt = contributorSection(markdown);
  const blocks = readFencedBlocks(page, markdown);
  const errors: string[] = [];
  const exemptStart = exempt.length > 0 ? markdown.indexOf(exempt) : -1;
  const exemptEnd = exemptStart < 0 ? -1 : exemptStart + exempt.length;

  for (const name of removedNames) {
    const pattern = removedNamePatterns[name];

    if (pattern === undefined ? markdown.includes(name) : pattern.test(markdown)) {
      errors.push(`removed name: ${name}`);
    }
  }

  for (const match of markdown.matchAll(/workspace:\*/g)) {
    const offset = match.index ?? -1;

    if (offset < exemptStart || offset >= exemptEnd) {
      errors.push('workspace:* outside contributor section');
      break;
    }
  }

  for (const block of blocks) {
    const blockOffset = markdown.split('\n').slice(0, block.line - 1)
      .join('\n').length + (block.line > 1 ? 1 : 0);
    const isInExempt = blockOffset >= exemptStart && blockOffset < exemptEnd;

    if ((block.code.includes('--filter') || block.code.includes('@mndw/cli exec')) && !isInExempt) {
      errors.push(`workspace-only command at ${block.line}`);
    }
  }

  if (
    page !== 'docs/plugin-author/guides/windows.md'
    && blocks.some((block) => /--backend\s+(?:sh|go)(?:\s|$)/.test(block.code))
  ) {
    const firstFence = blocks[0]?.line ?? Number.POSITIVE_INFINITY;
    const beforeFence = markdown.split('\n').slice(0, firstFence - 1)
      .join('\n');

    if (!beforeFence.includes('/guides/windows')) {
      errors.push('missing Windows link before first fenced block');
    }
  }

  return errors;
}

function missingPluginFolderArguments(page: string, markdown: string): string[] {
  const errors: string[] = [];
  const commands = /\bnpx\s+mndw\s+(dev|validate|pack|zip)\b/g;
  const nonArguments = new Set(['and', 'for', 'from', 'in', 'then', 'to', 'with']);

  for (const match of markdown.matchAll(commands)) {
    const tail = markdown.slice((match.index ?? 0) + match[0].length);
    const argumentToken = /^\s+([^\s`]+)/.exec(tail)?.[1];
    const argument = argumentToken?.replace(/[.,;:!?]+$/, '');

    if (
      argument === undefined
      || (argument.length === 0 && argumentToken !== '.')
      || argument.startsWith('--')
      || nonArguments.has(argument.toLowerCase())
    ) {
      errors.push(`${page}: npx mndw ${match[1]} needs a plugin folder argument`);
    }
  }

  return errors;
}

describe('author documentation content constraints', () => {
  it('allows workspace syntax inside the contributor section', () => {
    const markdown =
      '## Working in a clone of mndw\nUse workspace:* and pnpm --filter @mndw/cli exec.\n\n```sh\ntrue\n```';

    expect(contentErrors('docs/plugin-author/contributing.md', markdown)).toEqual([]);
  });

  it('rejects workspace-only commands outside the contributor section', () => {
    const markdown = '```sh\npnpm --filter @mndw/cli exec mndw validate .\n```\n';

    expect(contentErrors('docs/plugin-author/guides/manifest.md', markdown)).toContain(
      'workspace-only command at 1',
    );
  });

  it('rejects the removed frontend hostInfo but allows the Nim backend.hostInfo() call', () => {
    const page = 'docs/plugin-author/guides/nim-backend.md';

    expect(contentErrors(page, 'Read `ctx.hostInfo.locale`.')).toContain('removed name: hostInfo');
    expect(contentErrors(page, '- `hostInfo` for the active UI locale and theme;')).toContain('removed name: hostInfo');
    expect(contentErrors(page, '```ts\nconst info = context.hostInfo;\n```')).toContain('removed name: hostInfo');
    expect(contentErrors(page, 'Call `backend.hostInfo` once.')).toContain('removed name: hostInfo');
    expect(contentErrors(page, '```nim\nlet info = backend.hostInfo()\n```\n`backend.hostInfo()` returns it.')).toEqual(
      [],
    );
    expect(contentErrors(page, '`backend.hostInfo()` and `ctx.hostInfo`')).toContain('removed name: hostInfo');
  });

  it('rejects the removed context event call but allows backend event APIs and the C++ wire name', () => {
    const page = 'docs/plugin-author/guides/nim-backend.md';

    expect(contentErrors(page, 'Call `context.events.subscribe` from the plugin.')).toContain(
      'removed name: events.subscribe',
    );
    expect(contentErrors(page, '`mndw.events.subscribe` and `events.subscribe`')).toEqual([]);
  });

  it('requires a Windows link before backend instructions', () => {
    const missing = '```sh\nnpx mndw create demo --backend sh\n```';
    const linked = '[Windows setup](/guides/windows)\n\n```sh\nnpx mndw create demo --backend sh\n```';

    expect(contentErrors('docs/plugin-author/guides/shell-backend.md', missing)).toContain(
      'missing Windows link before first fenced block',
    );
    expect(contentErrors('docs/plugin-author/guides/shell-backend.md', linked)).toEqual([]);
  });

  it('checks only non-pending pages', () => {
    const errors: string[] = [];

    for (const page of authorDocPages(repoRoot)) {
      errors.push(...contentErrors(page, readFileSync(resolve(repoRoot, page), 'utf8')));
    }

    expect(errors).toEqual([]);
  });

  it('passes a plugin folder argument in public CLI command examples', () => {
    const errors: string[] = [];

    for (const page of authorDocPages(repoRoot)) {
      errors.push(...missingPluginFolderArguments(page, readFileSync(resolve(repoRoot, page), 'utf8')));
    }

    expect(errors).toEqual([]);
  });
});

describe('documented runtime facts', () => {
  it('matches the setup guide Node.js version to the CLI engine requirement', () => {
    const cliPackage = JSON.parse(readFileSync(resolve(repoRoot, 'tooling/cli/package.json'), 'utf8')) as {
      engines?: {node?: string};
    };
    const required = /^>=\s*(\d+)/.exec(cliPackage.engines?.node ?? '')?.[1];
    const setup = readFileSync(resolve(repoRoot, 'docs/plugin-author/guides/project-setup.md'), 'utf8');
    const documented = /Node(?:\.js)?\s+(\d+)/.exec(setup)?.[1];

    expect(required).toBeDefined();
    expect(documented).toBe(required);
  });

  it('matches the local development guide UI port to the CLI dev server default', () => {
    const dev = createProgram().commands.find((command) => command.name() === 'dev');
    const uiPort = dev?.options.find((option) => option.long === '--ui-port')?.defaultValue;
    const markdown = readFileSync(resolve(repoRoot, 'docs/plugin-author/guides/local-development.md'), 'utf8');

    expect(uiPort).toEqual(expect.any(Number));
    expect(markdown).toContain(String(uiPort));
  });
});

describe('Task 3 and 4 author pages', () => {
  it('uses npm-only commands in public code examples', () => {
    for (const page of authorDocPages(repoRoot)) {
      assertNpmOnlyCommands(page);
    }
  });

  it('lists every CLI command on the reference page', () => {
    const cli = readFileSync(resolve(repoRoot, 'docs/plugin-author/reference/cli.md'), 'utf8');

    for (const command of ['npx mndw create', 'npx mndw dev', 'npx mndw validate', 'npx mndw pack', 'npx mndw zip']) {
      expect(cli).toContain(command);
    }

    expect(cli).toContain('/guides/local-development');
    expect(cli).toContain('/guides/validation-and-packaging');
  });
});

describe('Task 3 and 4 sidebar documentation', () => {
  it('lists the documentation pages in the main sidebar', () => {
    const config = readFileSync(resolve(repoRoot, 'docs/plugin-author/.vitepress/config.mts'), 'utf8');
    const expectedPaths = [
      '/',
      '/install',
      '/guides/project-setup',
      '/guides/windows',
      '/tutorials/hello-widget',
      '/tutorials/rci-device-name-widget',
      '/guides/rxjs',
      '/guides/rci-api',
      '/reference/cli',
      '/api/',
    ];

    for (const path of expectedPaths) {
      expect(config).toContain(`link: '${path}'`);
    }

    expect(config).toContain('{text: \'What is mndw\', link: \'/\'}');
    expect(config).toMatch(/nav:\s*\[\s*\]/);
  });
});

describe('upgrade guide navigation', () => {
  it('chains the upgrade guides oldest to newest with their sidebar labels', () => {
    const guidesDir = resolve(repoRoot, 'docs/plugin-author/guides');
    const config = readFileSync(resolve(repoRoot, 'docs/plugin-author/.vitepress/config.mts'), 'utf8');
    const minors = readdirSync(guidesDir)
      .map((file) => /^upgrading-to-0-(\d+)\.md$/.exec(file)?.[1])
      .filter((minor): minor is string => minor !== undefined)
      .map(Number)
      .sort((left, right) => left - right);
    const label = (minor: number): string => `Upgrading 0.${minor - 1} → 0.${minor}`;
    const link = (minor: number): string => `/guides/upgrading-to-0-${minor}`;

    expect(minors.length).toBeGreaterThan(1);

    minors.forEach((minor, index) => {
      const page = `upgrading-to-0-${minor}.md`;
      const frontmatter = /^---\n([\s\S]*?)\n---/.exec(readFileSync(resolve(guidesDir, page), 'utf8'))?.[1] ?? '';
      const oldest = index === 0;
      const newest = index === minors.length - 1;

      expect(config, `${page} sidebar item`).toContain(`{text: '${label(minor)}', link: '${link(minor)}'}`);
      expect(minors[index], `${page} follows the previous minor`).toBe(oldest ? minor : minors[index - 1] + 1);
      expect(frontmatter, `${page} prev`).toContain(
        oldest ? 'prev: false' : `prev:\n  text: '${label(minor - 1)}'\n  link: ${link(minor - 1)}\n`,
      );
      expect(frontmatter, `${page} next`).toContain(
        newest ? 'next: false' : `next:\n  text: '${label(minor + 1)}'\n  link: ${link(minor + 1)}`,
      );
    });
  });
});
