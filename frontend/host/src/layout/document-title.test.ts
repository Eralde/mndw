// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {resolveDocumentTitle} from './document-title.js';

const pluginPages = [
  {name: 'page-a', route: '/a', label: 'Page A'},
  {name: 'page-b', route: '/b', label: 'Page B'},
];

describe('resolveDocumentTitle', () => {
  it('uses the plugin label when it has no title override', () => {
    expect(resolveDocumentTitle({
      deviceName: 'Router',
      pathname: '/a/child',
      pluginPages,
      translate: (key): string => key,
    })).toBe('Page A — Router');
  });

  it('uses the override only for its plugin route', () => {
    const base = {
      deviceName: 'Router',
      pluginPages,
      pageTitleOverride: {pluginName: 'page-a', title: 'Custom title'},
      translate: (key: string): string => key,
    };

    expect(resolveDocumentTitle({...base, pathname: '/a'})).toBe('Custom title — Router');
    expect(resolveDocumentTitle({...base, pathname: '/b'})).toBe('Page B — Router');
    expect(resolveDocumentTitle({...base, pathname: '/settings'})).toBe('nav.settings — Router');
  });
});
