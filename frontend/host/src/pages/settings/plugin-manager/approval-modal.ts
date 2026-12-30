import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {openHostModal} from '../../../services/overlay/host-overlay.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import type {HostServices} from '../../../host-services.js';
import BackendApprovalModal from './BackendApprovalModal.svelte';
import type {CatalogDetails} from './catalog-model.js';
import {pluginHasBackend} from './plugin-backend.js';
import {compareVersions} from './version-compare.js';

function modalTitle(services: Pick<HostServices, 'locale'>, entry: PluginListEntry): string {
  const label = getPluginListPresentation(entry, services.locale.getLocale()).label;
  const update = entry.pendingUpdate;

  if (update === undefined) {
    return services.locale.hostT(
      pluginHasBackend(entry) ? 'settings.backend-approval-title' : 'settings.plugin-approval-title',
      {label},
    );
  }

  const values = {label, from: entry.version, to: update.version};

  switch (compareVersions(entry.version, update.version)) {
    case 'older':
      return services.locale.hostT('settings.update-title-downgrade', values);
    case 'same':
      return services.locale.hostT('settings.update-title-reinstall', values);
    case 'newer':
    case 'unknown':
      return services.locale.hostT('settings.update-title', values);
  }
}

export async function openApprovalModal(
  services: Pick<HostServices, 'locale' | 'hostOverlay'>,
  entry: PluginListEntry,
  signal?: AbortSignal,
  details?: CatalogDetails,
): Promise<'approve' | 'deny' | undefined> {
  if (signal?.aborted) {
    return undefined;
  }

  const session = openHostModal<'approve' | 'deny', {
    entry: PluginListEntry;
    details?: CatalogDetails | undefined;
    close: (result: 'approve' | 'deny') => void;
  }>(
    services.hostOverlay,
    BackendApprovalModal,
    {
      title: modalTitle(services, entry),
      // The upload flow puts focus back without scrolling; the layer's own restore would scroll to the opener.
      restoreFocus: false,
      props: {entry, details},
    },
  );
  const abort = (): void => session.close(undefined);

  signal?.addEventListener('abort', abort, {once: true});

  try {
    const event = await session.closed;

    return event.result;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
