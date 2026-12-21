import {describe, expect, it} from 'vitest';

import {extractVersionSection} from './changelog-section.js';

const changelog = [
  '# Changelog',
  '',
  'Intro text.',
  '',
  '## Unreleased',
  '',
  '### For users',
  '',
  '- Unreleased item.',
  '',
  '## 0.8.0 — 2026-12-21',
  '',
  '### For users',
  '',
  '- New item.',
  '- Another item.',
  '',
  '### For plugin authors',
  '',
  '- SDK item.',
  '',
  '## 0.7.0 — 2026-12-20',
  '',
  '### For users',
  '',
  '- Last item.',
  '',
].join('\n');

describe('extractVersionSection', () => {
  it('returns the body of the requested version section', () => {
    expect(extractVersionSection(changelog, '0.8.0')).toBe(
      '### For users\n\n- New item.\n- Another item.\n\n### For plugin authors\n\n- SDK item.',
    );
  });

  it('reports a missing version', () => {
    expect(() => extractVersionSection(changelog, '0.9.0')).toThrow(/no section for version 0\.9\.0/);
  });

  it('reports an empty section', () => {
    const empty = '## 0.8.0 — 2026-12-21\n\n## 0.7.0 — 2026-12-20\n\n- Last item.\n';

    expect(() => extractVersionSection(empty, '0.8.0')).toThrow(/section for version 0\.8\.0 is empty/);
  });

  it('reads the last section up to the end of the file', () => {
    expect(extractVersionSection(changelog, '0.7.0')).toBe('### For users\n\n- Last item.');
  });

  it('never matches the Unreleased section', () => {
    expect(() => extractVersionSection(changelog, 'Unreleased')).toThrow(/not a release version/);
  });

  it('does not match a version that is a prefix of another', () => {
    const prefixed = '## 0.7.10 — 2026-12-21\n\n- newer.\n\n## 0.7.1 — 2026-12-20\n\n- older.\n';

    expect(extractVersionSection(prefixed, '0.7.1')).toBe('- older.');
  });

  it('rewrites relative links against the link base and leaves other links alone', () => {
    const linked =
      '## 0.8.0 — 2026-12-21\n\n[guide](docs/guide.md), [site](https://example.com), [anchor](#section), [root](/docs/root.md)\n';
    const linkBase = 'https://github.com/Eralde/mndw/blob/v0.8.0/';

    expect(extractVersionSection(linked, '0.8.0', linkBase)).toBe(
      `[guide](${linkBase}docs/guide.md), [site](https://example.com), [anchor](#section), [root](/docs/root.md)`,
    );
  });
});
