import {DestroyRef, type Signal, signal} from '@angular/core';
import type {TileSize, WidgetTile} from '../tile.js';

export function createTileSizeSignal(tile: WidgetTile, destroyRef: DestroyRef): Signal<TileSize> {
  const size = signal(tile.size);
  const subscription = tile.size$.subscribe((next) => size.set(next));

  destroyRef.onDestroy(() => subscription.unsubscribe());

  return size.asReadonly();
}
