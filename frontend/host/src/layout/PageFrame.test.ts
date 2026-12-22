// @vitest-environment happy-dom
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, describe, expect, it} from 'vitest';
import PageFrame from './PageFrame.svelte';

const components: Array<ReturnType<typeof mount>> = [];

afterEach(async () => {
  for (const component of components.splice(0)) {
    await unmount(component);
  }

  document.body.replaceChildren();
});

describe('PageFrame', () => {
  it('renders the host title and reports its header places', () => {
    const target = document.createElement('div');
    const onHeader = (
      parts: {header: HTMLElement; title: HTMLHeadingElement; afterTitle: HTMLElement; end: HTMLElement},
    ) => {
      expect(parts.title.textContent).toBe('Fixture page');
      expect(parts.afterTitle.parentElement?.classList.contains('mndw-page-frame__lead')).toBe(true);
      expect(parts.end.parentElement?.classList.contains('mndw-page-frame__header')).toBe(true);
    };

    document.body.append(target);

    const component = mount(PageFrame, {target, props: {title: 'Fixture page', onHeader}});

    components.push(component);
    flushSync();

    expect(target.querySelector('h1')?.textContent).toBe('Fixture page');
    expect(target.querySelector('.mndw-page-frame__body')).not.toBeNull();
  });

  it('keeps a visually hidden heading when frame is disabled', () => {
    const target = document.createElement('div');

    document.body.append(target);

    const component = mount(PageFrame, {target, props: {title: 'Terminal', frame: false}});

    components.push(component);
    flushSync();

    const heading = target.querySelector('h1');

    expect(heading?.textContent).toBe('Terminal');
    expect(target.querySelector('.mndw-page-frame__header')?.classList.contains('mndw-visually-hidden')).toBe(true);
    expect(target.firstElementChild?.classList.contains('mndw-page-frame--bare')).toBe(true);
  });

  it('focuses its title without scrolling', () => {
    const target = document.createElement('div');

    document.body.append(target);

    const component = mount(PageFrame, {target, props: {title: 'Focus target'}});

    components.push(component);
    flushSync();

    const heading = target.querySelector<HTMLHeadingElement>('h1');

    if (heading === null) {
      throw new Error('Page frame title was not rendered');
    }

    (component as unknown as {focusTitle(): void}).focusTitle();

    expect(document.activeElement).toBe(heading);
  });
});
