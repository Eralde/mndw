// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import type {PluginUpdateChanges} from '../../../runtime/plugin-types.js';
import UpdateChanges from './UpdateChanges.svelte';

function mountChanges(changes: PluginUpdateChanges): {component: ReturnType<typeof mount>; target: HTMLElement} {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(UpdateChanges, {target, props: {changes}});

  flushSync();

  return {component, target};
}

describe('UpdateChanges', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each(
    [
      [
        'authorChanged',
        'The author of this plugin changed. Review the update as if it were a new plugin.',
        '.mndw-update-changes__author-changed',
        '.mndw-update-changes__source-changed',
      ],
      [
        'sourceChanged',
        'This update comes from another source than the installed version. Review it fully.',
        '.mndw-update-changes__source-changed',
        '.mndw-update-changes__author-changed',
      ],
    ] as const,
  )('shows the %s review line with warning styling as the only change', (flag, text, selector, other) => {
    const {component, target} = mountChanges({
      needsApproval: true,
      backendFiles: false,
      otherFiles: false,
      [flag]: true,
    });
    const line = target.querySelector(selector);

    expect(line?.textContent?.trim()).toBe(text);
    expect(line?.classList.contains('mndw-update-changes__warning')).toBe(true);
    expect(target.querySelector(other)).toBeNull();

    void unmount(component);
  });
});
