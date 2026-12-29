/** @module @mndw/sdk/interfaces */
import {
  type DeviceProfile,
  type InterfaceCollection,
  type ModelPlugin,
  createEntityModel,
  fromResults,
} from '@rci-tools/interfaces';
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

const deviceProfileFor = (info: DeviceInfo, replies: InterfaceReplies): DeviceProfile => {
  return {
    mode: replies.mode,
    features: flagsOf(info.features),
    components: flagsOf(info.components),
  };
};

export interface CreateInterfacesOptions {
  /**
   * Entity classes for this plugin's own collection: rules for interface types the package does not model, and
   * replacements of built-in classes. Other plugins do not see them. A wrong extension (a priority outside 1-99, a
   * reserved id, a class replaced twice) throws from `createInterfaces`.
   */
  readonly plugins?: readonly ModelPlugin[];
}

/**
 * Builds typed interface entities from the host's shared device replies. Reads and writes still go through
 * `source`; the entities only describe the replies they were built from.
 */
export function createInterfaces(ctx: PluginContext, options: CreateInterfacesOptions = {}): PluginInterfaces {
  // A host older than the SDK has no `interfaces`; fail here with a reason instead of at the first property read.
  const source = (ctx.device as {readonly interfaces?: PluginInterfaceSource}).interfaces;

  if (source === undefined) {
    throw new Error('This mndw host has no device.interfaces; update mndw to use @mndw/sdk/interfaces.');
  }

  // Copied now, so a later change of the caller's array cannot change what the models are built with.
  const plugins = [...(options.plugins ?? [])];

  // The model checks its plugins when it is created, not when it first reads. Build one now, without replies, so a
  // wrong extension fails here and not inside the first `collection` read or a `collection$` subscription.
  createEntityModel({plugins, runtime: () => ({mode: 'router', features: {}, components: {}})});

  let built: {readonly replies: InterfaceReplies; readonly collection: InterfaceCollection} | undefined;

  // One collection per reply set, so the getter and every subscriber share it and a draft created in it stays in it.
  const collectionFor = (replies: InterfaceReplies): InterfaceCollection => {
    if (built?.replies === replies) {
      return built.collection;
    }

    const runtime = deviceProfileFor(ctx.device.info, replies);
    const model = createEntityModel({plugins, runtime: () => runtime});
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
