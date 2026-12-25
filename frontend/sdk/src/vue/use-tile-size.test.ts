import {type Ref, effectScope} from 'vue';
import {describe, expect, it} from 'vitest';
import {createTestPluginContext} from '../testing/plugin-context.js';
import type {TileSize} from '../tile.js';
import {useTileSize} from './use-tile-size.js';

describe('useTileSize', () => {
  it('follows fixture size changes and stops when the effect scope stops', () => {
    const fixture = createTestPluginContext();
    const scope = effectScope();
    let size: Readonly<Ref<TileSize>> | undefined;

    scope.run(() => {
      size = useTileSize(fixture.context);
    });

    expect(size?.value.widthClass).toBe('medium');
    fixture.setTileSize({width: 350});
    expect(size?.value.widthClass).toBe('narrow');
    scope.stop();
    fixture.setTileSize({width: 600});
    expect(size?.value.widthClass).toBe('narrow');

    fixture.unmount();
  });
});
