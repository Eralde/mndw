// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import enCatalog from '../i18n/en.json';
import {mountTileSizeWidget} from './tile-size-widget.js';

const fixtures: Array<{unmount(): void}> = [];

function mount(size: Parameters<typeof createTestPluginContext>[0] = {}): {
  container: HTMLElement;
  fixture: ReturnType<typeof createTestPluginContext>;
  widget: ReturnType<typeof mountTileSizeWidget>;
} {
  const fixture = createTestPluginContext({...size, i18n: createTestI18n(enCatalog)});
  const container = document.createElement('div');

  document.body.append(container);
  fixtures.push(fixture);

  if (fixture.context.kind !== 'widget') {
    throw new Error('expected a widget context');
  }

  return {container, fixture, widget: mountTileSizeWidget(container, fixture.context)};
}

function parts(container: HTMLElement): string[] {
  return ['.stat', '.list', '.chart'].filter((selector) => {
    return container.querySelector(selector) !== null;
  });
}

afterEach(() => {
  document.body.replaceChildren();

  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }
});

describe('tile size widget', () => {
  it('draws a stat, then a list, then a list with a chart as the tile grows', () => {
    const {container, fixture} = mount({tile: {size: {width: 300}}});

    expect(parts(container)).toEqual(['.stat']);
    expect(container.querySelector('.value')?.textContent).toBe('300 px');

    fixture.setTileSize({width: 480});
    expect(parts(container)).toEqual(['.list']);

    fixture.setTileSize({width: 700});
    expect(parts(container)).toEqual(['.list', '.chart']);
  });

  it('lists a height of "by content" and no grid units in the mobile layout', () => {
    const {container} = mount({tile: {size: {layout: 'mobile', width: 500}}});
    const values = [...container.querySelectorAll('.list dd')].map((dd) => dd.textContent);

    expect(values).toEqual(['mobile', '500 px', 'by content', 'none', 'medium', 'auto']);
  });

  it('stops following the size after unmount', () => {
    const {container, fixture, widget} = mount({tile: {size: {width: 300}}});

    const root = container.firstElementChild;

    widget.unmount();
    fixture.setTileSize({width: 700});

    expect(root?.getAttribute('data-view')).toBe('stat');
  });

  it('hides the note on a short tile through the host attribute', () => {
    const style = document.createElement('style');

    style.textContent = readFileSync(join(import.meta.dirname, 'index.css'), 'utf8');

    document.head.append(style);

    const noteDisplay = (heightClass: string): string => {
      const {container} = mount();
      const note = container.querySelector('.note');

      container.dataset.mndwTileHeight = heightClass;

      return note === null ? 'missing' : getComputedStyle(note).display;
    };

    expect(noteDisplay('medium')).toBe('block');
    expect(noteDisplay('short')).toBe('none');
    style.remove();
  });
});
