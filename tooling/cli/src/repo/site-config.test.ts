import {describe, expect, test} from 'vitest';

import {parseSiteConfig} from './site-config.js';

const CONFIG = {
  name: 'Test plugins',
  homepage: 'https://example.org/plugins/',
  plugins: {
    'sample-widget': {
      author: {id: 'a-test', name: 'Test author'},
      source: 'https://example.org/source',
      license: 'MIT',
    },
  },
};

describe('repository site config', () => {
  test('applies keepPerLevel default and reads configured plugin ownership', () => {
    expect(parseSiteConfig(CONFIG)).toEqual({
      name: 'Test plugins',
      homepage: 'https://example.org/plugins/',
      keepPerLevel: 1,
      plugins: {
        'sample-widget': {
          author: {id: 'a-test', name: 'Test author'},
          source: 'https://example.org/source',
          license: 'MIT',
        },
      },
    });
  });

  test('accepts a positive per-level history limit', () => {
    expect(parseSiteConfig({...CONFIG, keepPerLevel: 3}).keepPerLevel).toBe(3);
  });

  test.each([0, -1, 1.5, '2'])('refuses invalid keepPerLevel %s', (keepPerLevel) => {
    expect(() => parseSiteConfig({...CONFIG, keepPerLevel})).toThrow('keepPerLevel must be a positive integer');
  });

  test('requires https source URLs and valid author ids', () => {
    const httpSource = {
      ...CONFIG,
      plugins: {'sample-widget': {...CONFIG.plugins['sample-widget'], source: 'http://example.org/source'}},
    };
    const invalidAuthor = {
      ...CONFIG,
      plugins: {'sample-widget': {...CONFIG.plugins['sample-widget'], author: {id: 'bad/id', name: 'Test'}}},
    };

    expect(() => parseSiteConfig(httpSource)).toThrow('must be a clean https URL');
    expect(() => parseSiteConfig(invalidAuthor)).toThrow('has an invalid author');
  });
});
