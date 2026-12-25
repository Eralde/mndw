import {type Ref} from 'vue';
import type {WidgetPluginContext} from '../context.js';
import type {TileSize} from '../tile.js';
import {useObservable} from './use-observable.js';

export function useTileSize(context: Pick<WidgetPluginContext, 'tile'>): Readonly<Ref<TileSize>> {
  return useObservable(context.tile.size$, context.tile.size);
}
