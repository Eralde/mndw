import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

import {isMainModule} from '../lib/is-main-module.mjs';

const LINK_PATTERN = /(\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g;
const SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;

const rewriteRelativeLinks = (body: string, linkBase: string): string => {
  return body.replace(
    LINK_PATTERN,
    (_match: string, open: string, target: string, close: string) => {
      if (SCHEME_PATTERN.test(target) || target.startsWith('#') || target.startsWith('/')) {
        return `${open}${target}${close}`;
      }

      return `${open}${linkBase}${target}${close}`;
    },
  );
};

const REPO_ROOT = resolve(import.meta.dirname, '../..');

/**
 * Returns the body of a version's CHANGELOG.md section: the lines after its `## <V> — <YYYY-MM-DD>` heading,
 * up to the next `## ` heading, with surrounding blank lines trimmed. With `linkBase`, relative markdown link
 * targets are prefixed with it so they resolve on the GitHub Release page.
 */
export const extractVersionSection = (changelog: string, version: string, linkBase?: string): string => {
  if (version === 'Unreleased') {
    throw new Error('CHANGELOG.md Unreleased section is not a release version');
  }

  const lines = changelog.split('\n');
  const headingPrefix = `## ${version} — `;
  const start = lines.findIndex((line) => line.startsWith(headingPrefix));

  if (start < 0) {
    throw new Error(`CHANGELOG.md has no section for version ${version}`);
  }

  const bodyLines = lines.slice(start + 1);
  const nextHeading = bodyLines.findIndex((line) => line.startsWith('## '));
  const body = (nextHeading < 0 ? bodyLines : bodyLines.slice(0, nextHeading)).join('\n').trim();

  if (body === '') {
    throw new Error(`CHANGELOG.md section for version ${version} is empty`);
  }

  return linkBase === undefined ? body : rewriteRelativeLinks(body, linkBase);
};

const main = (): number => {
  const version = process.argv[2];
  const linkBase = process.argv[3];

  if (version === undefined || version === '') {
    console.error('Usage: node build/release/changelog-section.ts <version> [link-base]');

    return 1;
  }

  try {
    const changelog = readFileSync(resolve(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    const section = extractVersionSection(changelog, version, linkBase);

    process.stdout.write(`${section}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));

    return 1;
  }

  return 0;
};

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = main();
}
