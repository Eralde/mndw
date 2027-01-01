// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {TileSize} from '@mndw/sdk-internal';
import {TestResizeObserver} from '../pages/opkg/test-resize-observer.js';
import {createTileSizeSource} from './tile-size.js';

function setup(layout: 'grid' | 'mobile' = 'grid') {
  const mount = document.createElement('div');
  let rect = {width: 0, height: 0};

  vi.spyOn(mount, 'getBoundingClientRect').mockImplementation(() => rect as DOMRect);
  document.body.append(mount);

  const source = createTileSizeSource({mount, layout});
  const seen: TileSize[] = [];

  source.subscribe((size) => seen.push(size));

  return {
    mount,
    source,
    seen,
    /** Plays what the browser does: the container changes size and the observer fires. */
    resize: (width: number, height: number): void => {
      rect = {width, height};

      TestResizeObserver.observing(mount).resize(width);
    },
  };
}

describe('createTileSizeSource', () => {
  beforeEach(() => {
    TestResizeObserver.reset();
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();

    document.documentElement.style.fontSize = '';
    document.body.innerHTML = '';
  });

  it('turns the container pixels into size classes and mirrors them in data attributes', () => {
    const {mount, source, seen, resize} = setup();

    resize(300, 150);

    expect(source.getSize()).toEqual({
      layout: 'grid',
      width: 300,
      height: 150,
      widthClass: 'narrow',
      heightClass: 'short',
      grid: null,
    });
    expect(mount.dataset.mndwTileLayout).toBe('grid');
    expect(mount.dataset.mndwTileWidth).toBe('narrow');
    expect(mount.dataset.mndwTileHeight).toBe('short');

    resize(700, 450);

    expect(mount.dataset.mndwTileWidth).toBe('wide');
    expect(mount.dataset.mndwTileHeight).toBe('tall');
    expect(seen.map(({widthClass}) => widthClass)).toEqual(['narrow', 'wide']);
  });

  it('classifies the raw width but publishes it rounded, and stays quiet when nothing changed', () => {
    const {source, seen, resize} = setup();

    resize(359.6, 240);

    expect(source.getSize()).toMatchObject({width: 360, widthClass: 'narrow'});

    resize(359.7, 240);
    resize(360, 240);

    expect(seen.map(({width, widthClass}) => [width, widthClass])).toEqual([[360, 'narrow'], [360, 'medium']]);
  });

  it('resolves the rem cut-offs against the root font size', () => {
    document.documentElement.style.fontSize = '20px';

    const {source, resize} = setup();

    resize(400, 240);

    expect(source.getSize().widthClass).toBe('narrow');
  });

  it('ignores a 0×0 reading and keeps the last size', () => {
    const {source, seen, resize} = setup();

    resize(500, 300);
    resize(0, 0);

    expect(source.getSize()).toMatchObject({width: 500, height: 300});
    expect(seen).toHaveLength(1);
  });

  it('has no height and no grid in the mobile layout', () => {
    const {mount, source, resize} = setup('mobile');

    source.update({grid: {w: 4, h: 3}});
    resize(340, 800);

    expect(source.getSize()).toEqual({
      layout: 'mobile',
      width: 340,
      height: null,
      widthClass: 'narrow',
      heightClass: 'auto',
      grid: null,
    });
    expect(mount.dataset.mndwTileHeight).toBe('auto');
    expect(mount.dataset.mndwTileLayout).toBe('mobile');
  });

  it('emits a size with grid null when the tile moves from the grid to the mobile layout', () => {
    const {source, seen, resize} = setup();

    resize(480, 240);
    source.update({grid: {w: 4, h: 4}});

    expect(source.getSize().grid).toEqual({w: 4, h: 4});

    source.update({layout: 'mobile', grid: null});

    expect(seen.at(-1)).toMatchObject({layout: 'mobile', height: null, heightClass: 'auto', grid: null});
  });

  it('stops observing and publishing after destroy', () => {
    const {source, seen, resize, mount} = setup();

    resize(480, 240);
    source.destroy();
    source.update({layout: 'mobile'});
    source.refresh();

    expect(() => TestResizeObserver.observing(mount)).toThrow();
    expect(seen).toHaveLength(1);
  });
});
