/** @module @mndw/sdk/interfaces */
import {type InterfaceCollection, type RuntimeInput, createEntityModel, fromResults} from '@rci-tools/interfaces';
import {type Observable, map} from 'rxjs';
import type {DeviceInfo, PluginContext} from '../context.js';
import type {InterfaceReplies, PluginInterfaceSource} from '../interface-source.js';

export interface PluginInterfaces {
  /**
   * Built from the last replies and private to this plugin context; null before the first read. Entities never
   * change: a newer reply set gives a new collection of new entities.
   */
  readonly collection: InterfaceCollection | null;
  /** Emits a new collection for the current replies once they exist and for every newer set. */
  readonly collection$: Observable<InterfaceCollection>;
  /** `ctx.device.interfaces`: `refresh()`, `apply()` and the raw replies. */
  readonly source: PluginInterfaceSource;
}

// Names are lowercased like `DeviceInfo.hasFeature()` and `hasComponent()` do, so a lookup in the model and in the
// device info agree.
const flagsOf = (names: readonly string[]): Record<string, boolean> => {
  return Object.fromEntries(names.map((name) => [name.toLowerCase(), true]));
};

const runtimeInputFor = (info: DeviceInfo, replies: InterfaceReplies): RuntimeInput => {
  return {
    mode: replies.mode,
    features: flagsOf(info.features),
    components: flagsOf(info.components),
  };
};

/**
 * Builds typed interface entities from the host's shared device replies. Reads and writes still go through
 * `source`; the entities only describe the replies they were built from.
 */
export function createInterfaces(ctx: PluginContext): PluginInterfaces {
  // A host older than the SDK has no `interfaces`; fail here with a reason instead of at the first property read.
  const source = (ctx.device as {readonly interfaces?: PluginInterfaceSource}).interfaces;

  if (source === undefined) {
    throw new Error('This mndw host has no device.interfaces; update mndw to use @mndw/sdk/interfaces.');
  }

  let built: {readonly replies: InterfaceReplies; readonly collection: InterfaceCollection} | undefined;

  // One collection per reply set, so the getter and every subscriber share it and a draft created in it stays in it.
  const collectionFor = (replies: InterfaceReplies): InterfaceCollection => {
    if (built?.replies === replies) {
      return built.collection;
    }

    const runtime = runtimeInputFor(ctx.device.info, replies);
    const model = createEntityModel({runtime: () => runtime});
    const collection = model.fromResponses(fromResults({
      show: replies.show,
      sc: replies.sc,
      ipoe: replies.ipoe,
      ...(replies.ipvc === null ? {} : {ipvc: replies.ipvc}),
    }));

    built = {replies, collection};

    return collection;
  };

  return Object.freeze({
    get collection(): InterfaceCollection | null {
      const replies = source.replies;

      return replies === null ? null : collectionFor(replies);
    },
    collection$: source.replies$.pipe(map(collectionFor)),
    source,
  });
}
