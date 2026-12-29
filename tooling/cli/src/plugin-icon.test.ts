import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {type PluginManifestOutput, validateManifest} from '@mndw/sdk-internal';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {CliError} from './errors.js';
import {iconDevWarnings, iconRefusalSentence, iconSdkWarnings, levelHasIcon, readPluginIcon} from './plugin-icon.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24z"/></svg>';

const REFUSAL_REASONS = [
  'too-large',
  'not-utf8',
  'not-xml',
  'not-svg',
  'doctype',
  'processing-instruction',
  'element-not-allowed',
  'event-attribute',
  'external-reference',
  'foreign-attribute',
  'attribute-not-allowed',
  'no-viewbox',
  'too-deep',
  'too-many-elements',
  'nested-reference',
  'unsafe-markup',
] as const;

const manifestWith = (icon?: string): PluginManifestOutput => {
  return validateManifest({
    manifestVersion: 1,
    name: 'sample-widget',
    version: '1.0.0',
    type: 'widget',
    label: 'Sample',
    entry: 'index.js',
    ...(icon === undefined ? {} : {icon}),
    size: {w: 4, h: 3},
  });
};

describe('plugin icon', () => {
  let dir: string;

  const write = (rel: string, contents: string | Uint8Array): void => {
    mkdirSync(join(dir, rel, '..'), {recursive: true});
    writeFileSync(join(dir, rel), contents);
  };
  const messageOf = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      if (error instanceof CliError) {
        return error.message;
      }

      throw error;
    }

    throw new Error('Expected a CliError');
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-icon-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  describe('readPluginIcon', () => {
    it('has nothing to read for a manifest without an icon', () => {
      expect(readPluginIcon(dir, manifestWith())).toBeUndefined();
    });

    it('returns the path and the checked bytes of a good icon', () => {
      write('assets/icon.svg', SVG);

      const icon = readPluginIcon(dir, manifestWith('assets/icon.svg'));

      expect(icon?.rel).toBe('assets/icon.svg');
      expect(icon?.contents.toString('utf8')).toBe(SVG);
    });

    it('says which file is missing and what to do', () => {
      expect(messageOf(() => readPluginIcon(dir, manifestWith('assets/icon.svg')))).toBe(
        `Icon "assets/icon.svg" (the "icon" of manifest.json) is missing: there is no file ${
          join(dir, 'assets/icon.svg')
        }. Add the file, or remove "icon" from manifest.json.`,
      );
    });

    it.each([
      ['a folder that starts with a dot', '.assets/icon.svg'],
      ['a file name that starts with a dot', 'assets/.icon.svg'],
      ['a file named only by its extension', 'assets/.svg'],
    ])('refuses %s, because "mndw zip" leaves it out', (_name, icon) => {
      write(icon, SVG);

      expect(messageOf(() => readPluginIcon(dir, manifestWith(icon)))).toContain(
        'is in a hidden file or folder, and "mndw zip" leaves those out.',
      );
    });

    it('gives the Plain SVG advice to a file that Inkscape saved in its default format', () => {
      write(
        'assets/icon.svg',
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" '
          + 'viewBox="0 0 24 24" inkscape:version="1.3.2 (091e20e, 2023-11-25)"><path d="M0 0"/></svg>',
      );

      expect(messageOf(() => readPluginIcon(dir, manifestWith('assets/icon.svg')))).toContain('save as Plain SVG');
    });

    it('refuses a path in dist/, which "mndw pack" replaces', () => {
      write('dist/icon.svg', SVG);

      expect(messageOf(() => readPluginIcon(dir, manifestWith('dist/icon.svg')))).toContain(
        'is inside dist/, which "mndw pack" replaces with the build.',
      );
    });

    it('refuses a folder named like the icon', () => {
      mkdirSync(join(dir, 'assets/icon.svg'), {recursive: true});

      expect(messageOf(() => readPluginIcon(dir, manifestWith('assets/icon.svg')))).toContain(
        'is not a file inside the plugin folder',
      );
    });

    it('refuses a link to a file outside the plugin folder', () => {
      const outside = mkdtempSync(join(tmpdir(), 'mndw-icon-outside-'));

      try {
        writeFileSync(join(outside, 'icon.svg'), SVG);
        mkdirSync(join(dir, 'assets'));
        symlinkSync(join(outside, 'icon.svg'), join(dir, 'assets/icon.svg'));

        expect(messageOf(() => readPluginIcon(dir, manifestWith('assets/icon.svg')))).toContain(
          'is not a file inside the plugin folder',
        );
      } finally {
        rmSync(outside, {recursive: true, force: true});
      }
    });

    it.each([
      [
        'a script element',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script/></svg>',
        'an element an icon cannot use',
      ],
      ['no viewBox', '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>', 'needs a viewBox'],
      ['a file over 8192 bytes', `${SVG}${' '.repeat(8192)}`, 'is larger than 8192 bytes'],
    ])('refuses %s with a sentence about the file', (_name, contents, sentence) => {
      write('assets/icon.svg', contents);

      const message = messageOf(() => readPluginIcon(dir, manifestWith('assets/icon.svg')));

      expect(message).toContain('Icon "assets/icon.svg" (the "icon" of manifest.json)');
      expect(message).toContain(sentence);
    });
  });

  describe('iconRefusalSentence', () => {
    it('has a sentence for every reason of the shared check', () => {
      const reasons = REFUSAL_REASONS;

      for (const reason of reasons) {
        expect(iconRefusalSentence('a.svg', reason)).toMatch(
          /^Icon "a\.svg" \(the "icon" of manifest\.json\) \S.+\.$/u,
        );
      }
    });

    it.each(
      [
        ['too-large', 'is larger than 8192 bytes'],
        ['not-utf8', 'is not UTF-8 text'],
        ['not-xml', 'is not valid XML'],
        ['not-svg', 'does not start with an <svg> element'],
        ['doctype', 'has a DOCTYPE'],
        ['processing-instruction', 'has a processing instruction'],
        ['element-not-allowed', 'has an element an icon cannot use'],
        ['event-attribute', 'has an event attribute'],
        ['external-reference', 'has a value the check refuses'],
        ['foreign-attribute', 'has an attribute from another XML namespace'],
        ['attribute-not-allowed', 'has an attribute an icon cannot use'],
        ['no-viewbox', 'needs a viewBox'],
        ['too-deep', 'nested more than 32 levels'],
        ['too-many-elements', 'has more than 512 elements'],
        ['nested-reference', 'uses another mask or clip path'],
        ['unsafe-markup', 'has a comment, a CDATA section'],
      ] as const,
    )('says what is wrong for %s', (reason, wording) => {
      expect(iconRefusalSentence('a.svg', reason)).toContain(wording);
    });

    it('helps an Inkscape file whose version text looks like a call, and does not advise a tool it cannot vouch for', () => {
      const sentence = iconRefusalSentence('a.svg', 'external-reference');

      expect(sentence).toContain('inkscape:version');
      expect(sentence).toContain('save as Plain SVG');
      expect(REFUSAL_REASONS.map((reason) => iconRefusalSentence('a.svg', reason)).join(' ')).not.toContain('SVGO');
    });
  });

  describe('the SDK level', () => {
    const useSdk = (version: string): void => {
      write('node_modules/@mndw/sdk/package.json', JSON.stringify({name: '@mndw/sdk', version}));
    };

    it.each([
      ['0.8', false],
      ['0.0', false],
      ['0.9', true],
      ['0.10', true],
      ['1', true],
      ['2', true],
    ])('level %s has the icon field: %s', (level, expected) => {
      expect(levelHasIcon(level)).toBe(expected);
    });

    it('warns when the project builds with an SDK older than 0.9', () => {
      useSdk('0.8.3');

      const warnings = iconSdkWarnings(dir, manifestWith('assets/icon.svg'));

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('@mndw/sdk 0.8.3');
      expect(warnings[0]).toContain('Raise @mndw/sdk to 0.9 or newer');
    });

    it('is quiet for an SDK linked from the workspace of the plugin, whatever its version', () => {
      write('sdk-source/package.json', JSON.stringify({name: '@mndw/sdk', version: '0.8.3'}));
      mkdirSync(join(dir, 'node_modules/@mndw'), {recursive: true});
      symlinkSync(join(dir, 'sdk-source'), join(dir, 'node_modules/@mndw/sdk'), 'dir');

      expect(iconSdkWarnings(dir, manifestWith('assets/icon.svg'))).toEqual([]);
    });

    it('is quiet for SDK 0.9 and for a manifest without an icon', () => {
      useSdk('0.9.0');

      expect(iconSdkWarnings(dir, manifestWith('assets/icon.svg'))).toEqual([]);

      useSdk('0.8.3');

      expect(iconSdkWarnings(dir, manifestWith())).toEqual([]);
    });
  });

  describe('iconDevWarnings', () => {
    it('turns a missing or refused icon into a warning that ends with what the host shows', () => {
      const warnings = iconDevWarnings(dir, manifestWith('assets/icon.svg'));

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('is missing');
      expect(warnings[0]).toMatch(/The host shows the generic puzzle glyph until it is fixed\.$/u);
    });

    it('adds the SDK warning for a good icon of a project that builds with an older SDK', () => {
      write('assets/icon.svg', SVG);
      write('node_modules/@mndw/sdk/package.json', JSON.stringify({name: '@mndw/sdk', version: '0.8.3'}));

      expect(iconDevWarnings(dir, manifestWith('assets/icon.svg'))).toEqual([
        expect.stringContaining('this project builds with @mndw/sdk 0.8.3'),
      ]);
    });

    it('has nothing to say about a good icon', () => {
      write('assets/icon.svg', SVG);
      write('node_modules/@mndw/sdk/package.json', JSON.stringify({name: '@mndw/sdk', version: '0.9.0'}));

      expect(iconDevWarnings(dir, manifestWith('assets/icon.svg'))).toEqual([]);
    });
  });
});
