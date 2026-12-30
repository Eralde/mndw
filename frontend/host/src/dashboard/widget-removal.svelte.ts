import type {PluginRegistry} from '../runtime/plugin-registry.js';
import {getPluginLoadListOutcome, getPluginLoadState} from '../runtime/plugin-load-state.svelte.js';
import {hasTile} from '../runtime/plugin-surfaces.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {getPluginManifestPresentation} from '../services/plugin-catalog.service.js';
import {
  clearInstanceStorage,
  finalizeInstanceStorageRemoval,
  getInstanceStorageRevision,
} from '../services/storage.service.js';
import type {ToastStore} from '../services/toast/toast.svelte.js';
import {appState} from '../state/app.svelte.js';
import {type PersistedGridTile, parseWidgetTileId} from './grid-layout-persistence.js';
import type {LayoutState, TakenTile} from './layout-state.svelte.js';
import {getTileController, removeTileController} from './tile-controller.js';

const REMOVAL_TOAST_KEY = 'dashboard-widget-removal';
const REMOVAL_TOAST_DURATION_MS = 8000;

interface PendingRemoval extends TakenTile {
  pluginName: string;
  instanceId: string;
  storageRevision: symbol | undefined;
  mountSettlement: Promise<boolean> | null;
  toastId: number;
}

export interface WidgetRemoval {
  /** Takes the tile out of the layout and offers Undo. Its instance storage goes when the offer ends. */
  remove: (tileId: string, removedTile?: PersistedGridTile) => void;
  settle: () => void;
  /** The plugin lost its tile (disabled, deleted): nothing is left to undo. */
  settleIfPluginGone: () => void;
  settleIfToastGone: () => void;
}

/**
 * One removed tile at a time stays restorable while its Undo toast is up. The tile's
 * controller is already gone; only its instance storage is held back until the
 * offer ends, so Undo brings the plugin back with its settings.
 */
export function createWidgetRemoval(options: {
  layout: LayoutState;
  registry: Pick<PluginRegistry, 'get'>;
  toast: ToastStore;
  /** Called after Undo put the tile back, so the grid can show it again. */
  onRestored: () => void;
}): WidgetRemoval {
  const {layout, registry, toast, onRestored} = options;
  let pending: PendingRemoval | null = $state(null);

  const finalize = (): void => {
    const current = pending;

    if (current === null) {
      return;
    }

    pending = null;

    clearInstanceStorage(current.pluginName, current.instanceId);

    if (current.mountSettlement !== null) {
      const release = (): void => {
        finalizeInstanceStorageRemoval(current.pluginName, current.instanceId, current.storageRevision);
      };

      void current.mountSettlement.then(release, release);
    }
  };

  const undo = (): void => {
    const current = pending;

    if (current === null) {
      return;
    }

    pending = null;

    layout.putBack(current);
    onRestored();
    layout.persistNow();
    toast.dismiss(current.toastId);
  };

  return {
    remove: (tileId, removedTile) => {
      if (getPluginLoadListOutcome() !== 'ok') {
        return;
      }

      const parsed = parseWidgetTileId(tileId);

      if (parsed === null || !layout.has(tileId)) {
        removeTileController(tileId, {clearStorage: true});

        return;
      }

      // A keyed toast is replaced in place. Dispose the previous removed instance first
      // so its storage cannot survive past the only Undo action that referred to it.
      finalize();

      const controller = getTileController(tileId);
      const mountSettlement = controller?.handle?.whenReady() ?? null;
      const instanceId = `${parsed.pluginName}:${parsed.counter}`;
      const plugin = registry.get(parsed.pluginName);
      const label = controller?.getTileTitle()
        || (plugin === undefined
          ? undefined
          : getPluginManifestPresentation(
            plugin.entry,
            plugin.catalog,
            appState.locale,
          ).label)
        || parsed.pluginName;

      removeTileController(tileId, {clearStorage: false});

      const taken = layout.take(tileId, removedTile);

      layout.persistNow();

      const toastId = toast.info(
        hostT('dashboard.widget-removed', {label}),
        {
          key: REMOVAL_TOAST_KEY,
          duration: REMOVAL_TOAST_DURATION_MS,
          action: {label: hostT('common.undo'), onAction: undo},
        },
      );

      pending = {
        ...taken,
        pluginName: parsed.pluginName,
        instanceId,
        storageRevision: getInstanceStorageRevision(parsed.pluginName, instanceId),
        mountSettlement,
        toastId,
      };
    },
    settle: () => {
      finalize();

      toast.dismissKey(REMOVAL_TOAST_KEY);
    },
    settleIfPluginGone: () => {
      const current = pending;
      const state = current === null ? undefined : getPluginLoadState(current.pluginName);

      if (current !== null && (state === undefined || !hasTile(state))) {
        finalize();

        toast.dismiss(current.toastId);
      }
    },
    settleIfToastGone: () => {
      const current = pending;

      if (current !== null && !toast.toasts.some((item) => item.id === current.toastId)) {
        finalize();
      }
    },
  };
}
