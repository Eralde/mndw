import {Observable} from 'rxjs';
import {describe, expect, it} from 'vitest';
import {createTestPluginContext} from '../testing/plugin-context.js';
import type {TileSize, WidgetTile} from '../tile.js';
import {createTileSize} from './index.js';

describe('createTileSize', () => {
  it('follows fixture size changes and unsubscribes after the last store subscriber leaves', () => {
    const fixture = createTestPluginContext();
    let sourceIsSubscribed = false;
    const tile: WidgetTile = {
      ...fixture.context.tile,
      size$: new Observable<TileSize>((subscriber) => {
        sourceIsSubscribed = true;

        const subscription = fixture.context.tile.size$.subscribe(subscriber);

        return () => {
          sourceIsSubscribed = false;

          subscription.unsubscribe();
        };
      }),
    };
    const store = createTileSize(tile);
    const sizes: TileSize[] = [];
    const unsubscribe = store.subscribe((size) => sizes.push(size));

    expect(sourceIsSubscribed).toBe(true);
    fixture.setTileSize({width: 350});
    expect(sizes.map((size) => size.widthClass)).toEqual(['medium', 'narrow']);
    unsubscribe();
    expect(sourceIsSubscribed).toBe(false);

    fixture.unmount();
  });

  it('starts late subscribers with the current size, even after the context ends', () => {
    const fixture = createTestPluginContext();
    const store = createTileSize(fixture.context.tile);
    const firstSizes: TileSize[] = [];
    const unsubscribeFirst = store.subscribe((size) => firstSizes.push(size));

    expect(firstSizes).toEqual([fixture.context.tile.size]);
    unsubscribeFirst();
    fixture.setTileSize({width: 350});

    const secondSizes: TileSize[] = [];
    const unsubscribeSecond = store.subscribe((size) => secondSizes.push(size));

    expect(secondSizes).toEqual([fixture.context.tile.size]);
    unsubscribeSecond();
    fixture.setTileSize({width: 600});
    fixture.unmount();

    const endedSizes: TileSize[] = [];
    const unsubscribeEnded = store.subscribe((size) => endedSizes.push(size));

    expect(endedSizes).toEqual([fixture.context.tile.size]);
    unsubscribeEnded();
  });
});
