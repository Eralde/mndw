import type {PaletteTokenMap, Switchports} from '@mndw/sdk';
import type {PluginCapability} from '@mndw/sdk-internal';
import {
  API_TIMEOUT_MS,
  MGMT_APPROVE_URL,
  MGMT_CAPABILITY_URL,
  MGMT_DELETE_PACKAGES_URL,
  MGMT_DELETE_TIMEOUT_MS,
  MGMT_DELETE_URL,
  MGMT_DENY_URL,
  MGMT_DEVICE_HARDWARE_URL,
  MGMT_DISABLE_URL,
  MGMT_ENABLE_URL,
  MGMT_HISTORY_URL,
  MGMT_INSTALL_MARGIN_MS,
  MGMT_INSTALL_TIMEOUT_MS,
  MGMT_LIST_URL,
  MGMT_MENU_ICONS_URL,
  MGMT_MENU_URL,
  MGMT_MUTATION_TIMEOUT_MS,
  MGMT_PALETTE_URL,
  MGMT_PLUGIN_STORAGE_URL,
  MGMT_RESTART_URL,
  MGMT_RUNTIME_URL,
  MGMT_STORAGE_WRITE_TIMEOUT_MS,
  MGMT_TELEMETRY_URL,
  MGMT_UPLOAD_URL,
} from '../constants.js';
import {type MenuLayoutV1, menuLayoutSchema} from '../layout/menu/menu-layout.js';
import {type UploadedMenuIcon, menuIconCreatedSchema, menuIconListSchema} from '../layout/menu/menu-icon-library.js';
import {
  type RefusedPlugin,
  decodeMgmtList,
  decodeMgmtListEntry,
  decodeMgmtRefused,
} from '../runtime/mgmt-list-schema.js';
import {decodeDeviceHardware, emptySwitchports} from '../runtime/device-info-schema.js';
import type {PluginListEntry} from '../runtime/plugin-types.js';
import {type HistoryStorageStatus, decodeHistoryStorageStatus} from './history-storage-schema.js';
import {getDaemonLimits, rememberDaemonLimits} from './daemon-limits.js';
import type {UserFacingDaemonErrorCode} from './daemon-error-code.generated.js';
import {isNonEmptyString, isRecord} from './json.js';
import {
  type PluginStorageImport,
  type PluginStorageImportResult,
  type PluginStorageOperation,
  type PluginStoragePatchResult,
  type PluginStorageSnapshot,
  decodePluginStorageImportResult,
  decodePluginStoragePatchResult,
  decodePluginStorageSnapshot,
  decodePluginStorageStatus,
  pluginStorageImportBody,
} from './plugin-storage-schema.js';
import {HostApiError, type RestClientOptions, createRestClient, malformedApiResponse} from './rest.js';
import {
  type RepositoryCatalog,
  type RepositoryStatus,
  decodeRepositoryCatalog,
  decodeRepositoryStatus,
} from './repository-schema.js';

const MGMT_REPOSITORY_URL = '/api/mgmt/repository';
const MGMT_REPOSITORY_SETTINGS_URL = '/api/mgmt/repository/settings';
const MGMT_REPOSITORY_REFRESH_URL = '/api/mgmt/repository/refresh';
const MGMT_REPOSITORY_CATALOG_URL = '/api/mgmt/repository/catalog';
const MGMT_REPOSITORY_INSTALL_URL = '/api/mgmt/repository/install';
/** How long the daemon lets one repository refresh run. */
export const MGMT_REPOSITORY_DAEMON_REFRESH_DEADLINE_MS = 20_000;
/** The host waits longer than the daemon so the daemon's answer, even a failure, arrives first. */
export const MGMT_REPOSITORY_REFRESH_TIMEOUT_MS = MGMT_REPOSITORY_DAEMON_REFRESH_DEADLINE_MS + 10_000;
/** Saving the setting waits for a running refresh to end (the daemon forgets the old catalog), so it waits as long. */
export const MGMT_REPOSITORY_SETTINGS_TIMEOUT_MS = MGMT_REPOSITORY_REFRESH_TIMEOUT_MS;

/** What the repository setting form sends: an address with an optional public key, or the compiled default. */
export type RepositorySettingsRequest = {address: string; publicKey?: string} | {useDefault: true};

export interface UploadResult {
  /**
   * `installed`: a new plugin was installed. `pending`: a new plugin waits for its first approval. `update`: a staged
   * update of an installed plugin waits for the operator; the installed version keeps running meanwhile.
   */
  status: 'installed' | 'pending' | 'update';
  entry: PluginListEntry;
}

export interface PackageDeleteResult {
  name: string;
  status: 'removed' | 'refused' | 'failed';
}

export type DeleteCleanupStatus = 'done' | 'failed' | 'timeout' | 'kept' | 'not-run' | 'none';

export interface DeletePluginOptions {
  /** Deletes the plugin's saved data unless false. */
  deleteData?: boolean;
  /** Removes the package names listed in `packages` when true. */
  deletePackages?: boolean;
  packages?: string[];
  /** Deletes what the plugin recorded as history unless false; the device does so when this is not sent. */
  deleteHistory?: boolean;
}

export interface DeletePluginResult {
  cleanup: DeleteCleanupStatus;
  dataKept: boolean;
  packages: PackageDeleteResult[];
  /** True: the plugin is gone, its history is still on the device and mndwd deletes it by itself later. */
  historyKept: boolean;
}

export interface RuntimeLimits {
  maxConcurrentExecTotal: number;
  maxConcurrentExecPerPlugin: number;
  maxSupervisedServices: number;
  currentExec: number;
  reservedServices: number;
  supportedServiceProtocols: number[];
  /** Largest plugin ZIP the daemon accepts, in bytes. Absent from a daemon that predates it. */
  maxUploadBytes?: number;
  /** How long the daemon lets one opkg operation run, in milliseconds. Absent from a daemon that predates it. */
  opkgTimeoutMs?: number;
  /** Product target the daemon's backend ELF check uses. Absent when the platform is unknown or unsupported. */
  backendTarget?: string;
}

export class MgmtError extends HostApiError {
  constructor(message: string, code: string, detail?: unknown, status?: number) {
    super(message, code, detail, status);

    this.name = 'MgmtError';
  }
}

const makeMgmtError = (message: string, code: string, detail?: unknown, status?: number): MgmtError => {
  return new MgmtError(message, code, detail, status);
};

export interface MenuWriteOptions {
  /** Lets the request outlive the page: used when the page is being left with a write still pending. */
  keepalive?: boolean;
}

export interface PluginStorageWriteOptions {
  /** Lets the request outlive the page: used when the page is being left with a save still pending. */
  keepalive?: boolean;
  /** Ends the request early; the timeout still applies. */
  signal?: AbortSignal;
}

export interface MenuIconUploadResult {
  icon: UploadedMenuIcon;
  /** False when the library held the same bytes already: the answer is the icon stored before. */
  created: boolean;
}

/** The list answer with the installed plugins the daemon refuses (see `RefusedPlugin`). */
export interface PluginListWithRefused {
  plugins: PluginListEntry[];
  refused: RefusedPlugin[];
}

export interface MgmtClient {
  listPlugins(): Promise<PluginListEntry[]>;
  /** One read of the list, for the plugin manager: `listPlugins` drops the refused plugins. */
  listPluginsWithRefused(): Promise<PluginListWithRefused>;
  uploadPlugin(file: File): Promise<UploadResult>;
  /** The repository setting and the result of the last check; it never fetches. */
  getRepository(): Promise<RepositoryStatus>;
  /**
   * Sets the address and optional public key, or returns to the default. A `BAD_REQUEST` error's `detail` names the
   * field: `address`, `publicKey` or `useDefault`.
   */
  setRepositorySettings(settings: RepositorySettingsRequest): Promise<RepositoryStatus>;
  /** Fetches and verifies the repository index now. The daemon answers 200 with the outcome in `result`. */
  refreshRepository(): Promise<RepositoryStatus>;
  /** The stored verified catalog resolved for this device; it never fetches. */
  getRepositoryCatalog(): Promise<RepositoryCatalog>;
  /** Installs the offered version of a catalog plugin; the answer is the same as an upload's. */
  installFromRepository(name: string, version: string): Promise<UploadResult>;
  /** `update` identifies an installed plugin's staged update; `install` identifies a pending first-install archive. */
  approvePlugin(name: string, update?: string, install?: string): Promise<PluginListEntry>;
  enablePlugin(name: string): Promise<PluginListEntry>;
  disablePlugin(name: string): Promise<PluginListEntry>;
  setPluginCapability(name: string, capability: PluginCapability, enabled: boolean): Promise<PluginListEntry>;
  denyPlugin(name: string, update?: string, install?: string): Promise<void>;
  /** Offers safe package names for the delete confirmation dialog. */
  getDeletePackages(name: string): Promise<string[]>;
  /** Removes the plugin and optionally its data and safe package dependencies. */
  deletePlugin(
    name: string,
    options?: DeletePluginOptions,
  ): Promise<DeletePluginResult>;
  restartPlugin(name: string): Promise<void>;
  getRuntime(): Promise<RuntimeLimits>;
  getDeviceHardware(): Promise<{switchports: Switchports; usbPortCount: number}>;
  getPalette(): Promise<PaletteTokenMap | null>;
  putPalette(palette: PaletteTokenMap): Promise<void>;
  deletePalette(): Promise<void>;
  /** The layout stored on the device, or null when none is stored. A body the host cannot decode is an error. */
  getMenu(): Promise<MenuLayoutV1 | null>;
  putMenu(layout: MenuLayoutV1, options?: MenuWriteOptions): Promise<void>;
  /** Removes the stored layout; the computed default applies again. */
  deleteMenu(options?: MenuWriteOptions): Promise<void>;
  /** The icon library in upload order. A body the host cannot decode is an error. */
  getMenuIcons(): Promise<UploadedMenuIcon[]>;
  uploadMenuIcon(name: string, svg: string): Promise<MenuIconUploadResult>;
  /** Removes the icon; the device also clears it from every group of the stored menu. */
  deleteMenuIcon(id: string): Promise<void>;
  getTelemetry(): Promise<{enabled: boolean}>;
  setTelemetry(enabled: boolean): Promise<void>;
  /** The history size limit, what is used in all and by each plugin. 503 while the history store is not open. */
  getHistoryStorage(): Promise<HistoryStorageStatus>;
  /** Sets the size limit; the device accepts 4 to 256 MB and answers `BAD_REQUEST` outside it. */
  setHistoryLimit(limitBytes: number): Promise<void>;
  /**
   * Deletes the history a removed plugin left. `historyKept` true: it is not gone yet and the device finishes it by
   * itself. An installed plugin answers `CONFLICT`, an id with no history `NOT_FOUND`.
   */
  deletePluginHistory(pluginId: string): Promise<{historyKept: boolean}>;
  /** Whether the device holds the plugins' shared data already (it is filled once, from the first browser). */
  getPluginStorageStatus(): Promise<{filled: boolean}>;
  /** Fills the device from this browser's values; a device that is filled already answers `CONFLICT`. */
  importPluginStorage(plugins: PluginStorageImport, signal?: AbortSignal): Promise<PluginStorageImportResult>;
  /** Every entry of one plugin's shared data, and the id of the file they came from. */
  readPluginStorage(name: string, signal?: AbortSignal): Promise<PluginStorageSnapshot>;
  /** Applies the operations in one write. An `id` the device does not hold any more answers `STALE`. */
  patchPluginStorage(
    name: string,
    id: string,
    operations: readonly PluginStorageOperation[],
    options?: PluginStorageWriteOptions,
  ): Promise<PluginStoragePatchResult>;
}

export type MgmtTimeoutKind =
  | 'read'
  | 'mutation'
  | 'delete'
  | 'install'
  | 'repository-refresh'
  | 'repository-settings'
  | 'storage-write';
export type MutationOutcome = 'ok' | 'ambiguous' | 'rejected-maintenance' | 'error';

function timeoutMs(kind: MgmtTimeoutKind): number {
  switch (kind) {
    case 'read':
      return API_TIMEOUT_MS;
    case 'mutation':
      return MGMT_MUTATION_TIMEOUT_MS;
    case 'delete':
      return MGMT_DELETE_TIMEOUT_MS;
    case 'repository-refresh':
      return MGMT_REPOSITORY_REFRESH_TIMEOUT_MS;
    case 'repository-settings':
      return MGMT_REPOSITORY_SETTINGS_TIMEOUT_MS;
    case 'storage-write':
      return MGMT_STORAGE_WRITE_TIMEOUT_MS;
    case 'install': {
      const known = getDaemonLimits();

      return known === undefined ? MGMT_INSTALL_TIMEOUT_MS : known.opkgTimeoutMs + MGMT_INSTALL_MARGIN_MS;
    }
  }
}

function requireDecoded<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error('Malformed response');
  }

  return value;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isAbsentOrPositiveInteger(value: unknown): value is number | undefined {
  return value === undefined || (isNonNegativeInteger(value) && value > 0);
}

function decodePackageDeleteResults(value: unknown): PackageDeleteResult[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw malformedApiResponse(makeMgmtError);
  }

  const results: PackageDeleteResult[] = [];

  for (const item of value) {
    if (
      !isRecord(item)
      || !isNonEmptyString(item.name)
      || (item.status !== 'removed' && item.status !== 'refused' && item.status !== 'failed')
    ) {
      throw malformedApiResponse(makeMgmtError);
    }

    results.push({name: item.name, status: item.status});
  }

  return results;
}

function decodeDeleteCleanupStatus(value: unknown): DeleteCleanupStatus {
  if (value === undefined) {
    return 'none';
  }

  if (
    value === 'done'
    || value === 'failed'
    || value === 'timeout'
    || value === 'kept'
    || value === 'not-run'
    || value === 'none'
  ) {
    return value;
  }

  throw malformedApiResponse(makeMgmtError);
}

function validateRuntimeLimits(value: unknown): RuntimeLimits {
  if (
    !isRecord(value)
    || !isNonNegativeInteger(value.maxConcurrentExecTotal)
    || !isNonNegativeInteger(value.maxConcurrentExecPerPlugin)
    || !isNonNegativeInteger(value.maxSupervisedServices)
    || !isNonNegativeInteger(value.currentExec)
    || !isNonNegativeInteger(value.reservedServices)
    || !Array.isArray(value.supportedServiceProtocols)
    || !value.supportedServiceProtocols.every(isNonNegativeInteger)
    || !isAbsentOrPositiveInteger(value.maxUploadBytes)
    || !isAbsentOrPositiveInteger(value.opkgTimeoutMs)
    || (value.backendTarget !== undefined && !isNonEmptyString(value.backendTarget))
  ) {
    throw malformedApiResponse(makeMgmtError);
  }

  return {
    maxConcurrentExecTotal: value.maxConcurrentExecTotal,
    maxConcurrentExecPerPlugin: value.maxConcurrentExecPerPlugin,
    maxSupervisedServices: value.maxSupervisedServices,
    currentExec: value.currentExec,
    reservedServices: value.reservedServices,
    supportedServiceProtocols: value.supportedServiceProtocols,
    ...(value.maxUploadBytes === undefined ? {} : {maxUploadBytes: value.maxUploadBytes}),
    ...(value.opkgTimeoutMs === undefined ? {} : {opkgTimeoutMs: value.opkgTimeoutMs}),
    ...(value.backendTarget === undefined ? {} : {backendTarget: value.backendTarget}),
  };
}

export function classifyMutationFailure(error: unknown): MutationOutcome {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return 'ambiguous';
  }

  if (error instanceof TypeError) {
    return 'ambiguous';
  }

  if (error instanceof MgmtError && error.code === 'BACKEND_MAINTENANCE') {
    return 'rejected-maintenance';
  }

  return 'error';
}

export function createMgmtClient(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  makeSignal: (kind: MgmtTimeoutKind) => AbortSignal = (kind) => AbortSignal.timeout(timeoutMs(kind)),
  restOptions: RestClientOptions = {},
): MgmtClient {
  const rest = createRestClient(fetchImpl, makeMgmtError, restOptions);

  function timeout(kind: MgmtTimeoutKind, extra?: AbortSignal): AbortSignal {
    const limit = makeSignal(kind);

    return extra === undefined ? limit : AbortSignal.any([limit, extra]);
  }

  async function expectNoContent(response: Response): Promise<void> {
    if (response.status === 204) {
      return;
    }

    if (!response.ok) {
      throw await rest.errorFromResponse(response);
    }

    throw new MgmtError('The device returned an unexpected response.', 'UNKNOWN');
  }

  async function decodeInstallResponse(response: Response): Promise<UploadResult> {
    if (response.status === 201 || response.status === 202) {
      const entry = decodeMgmtListEntry(await rest.parseJson(response));

      if (response.status === 201) {
        return {status: 'installed', entry};
      }

      return {status: entry.pendingUpdate === undefined ? 'pending' : 'update', entry};
    }

    throw await rest.errorFromResponse(response);
  }

  function decodeWire<T>(decode: (body: unknown) => T, body: unknown): T {
    try {
      return decode(body);
    } catch {
      throw malformedApiResponse(makeMgmtError);
    }
  }

  async function postName(
    url: string,
    name: string,
    kind: MgmtTimeoutKind,
    update?: string,
    install?: string,
  ): Promise<Response> {
    const body: {name: string; update?: string; install?: string} = {name};

    if (update !== undefined) {
      body.update = update;
    }

    if (install !== undefined) {
      body.install = install;
    }

    return await rest.request(
      url,
      {
        method: 'POST',
        json: body,
        signal: timeout(kind),
        response: 'raw',
      },
    );
  }

  async function mutateEntry(url: string, name: string, update?: string, install?: string): Promise<PluginListEntry> {
    const response = await postName(url, name, url === MGMT_APPROVE_URL ? 'install' : 'mutation', update, install);

    return decodeMgmtListEntry(await rest.parseJson(response));
  }

  return {
    async listPlugins(): Promise<PluginListEntry[]> {
      return decodeMgmtList(await rest.request(MGMT_LIST_URL, {method: 'GET', signal: timeout('read')}));
    },

    async listPluginsWithRefused(): Promise<PluginListWithRefused> {
      const body = await rest.request(MGMT_LIST_URL, {method: 'GET', signal: timeout('read')});

      return {plugins: decodeMgmtList(body), refused: decodeMgmtRefused(body)};
    },

    async uploadPlugin(file: File): Promise<UploadResult> {
      // Deliberately unbounded: a 10 MiB plugin over a slow link legitimately outlives
      // API_TIMEOUT_MS, and aborting a partial upload would be a regression.
      const response = await rest.request(
        MGMT_UPLOAD_URL,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/zip'},
          body: file,
          response: 'raw',
        },
      );

      return await decodeInstallResponse(response);
    },

    async getRepository(): Promise<RepositoryStatus> {
      const body = await rest.request(MGMT_REPOSITORY_URL, {method: 'GET', signal: timeout('read')});

      return decodeWire(decodeRepositoryStatus, body);
    },

    async setRepositorySettings(settings: RepositorySettingsRequest): Promise<RepositoryStatus> {
      const json = 'useDefault' in settings
        ? {useDefault: true}
        : {
          address: settings.address,
          ...(settings.publicKey === undefined ? {} : {publicKey: settings.publicKey}),
        };
      const body = await rest.request(
        MGMT_REPOSITORY_SETTINGS_URL,
        {
          method: 'POST',
          json,
          signal: timeout('repository-settings'),
        },
      );

      return decodeWire(decodeRepositoryStatus, body);
    },

    async refreshRepository(): Promise<RepositoryStatus> {
      const body = await rest.request(
        MGMT_REPOSITORY_REFRESH_URL,
        {
          method: 'POST',
          signal: timeout('repository-refresh'),
        },
      );

      return decodeWire(decodeRepositoryStatus, body);
    },

    async getRepositoryCatalog(): Promise<RepositoryCatalog> {
      const body = await rest.request(MGMT_REPOSITORY_CATALOG_URL, {method: 'GET', signal: timeout('read')});

      return decodeWire(decodeRepositoryCatalog, body);
    },

    async installFromRepository(name: string, version: string): Promise<UploadResult> {
      // Unbounded like an upload: the daemon downloads up to 10 MiB and bounds the request itself.
      const response = await rest.request(
        MGMT_REPOSITORY_INSTALL_URL,
        {
          method: 'POST',
          json: {name, version},
          response: 'raw',
        },
      );

      return await decodeInstallResponse(response);
    },

    approvePlugin: (name, update, install) => mutateEntry(MGMT_APPROVE_URL, name, update, install),
    enablePlugin: (name) => mutateEntry(MGMT_ENABLE_URL, name),
    disablePlugin: (name) => mutateEntry(MGMT_DISABLE_URL, name),

    async setPluginCapability(name: string, capability: PluginCapability, enabled: boolean): Promise<PluginListEntry> {
      const body = await rest.request(
        MGMT_CAPABILITY_URL,
        {
          method: 'POST',
          json: {name, capability, enabled},
          signal: timeout('mutation'),
        },
      );

      return decodeMgmtListEntry(body);
    },

    async denyPlugin(name: string, update?: string, install?: string): Promise<void> {
      await postName(MGMT_DENY_URL, name, 'mutation', update, install);
    },

    async getDeletePackages(name: string): Promise<string[]> {
      const body = await rest.request(
        `${MGMT_DELETE_PACKAGES_URL}/${encodeURIComponent(name)}`,
        {
          method: 'GET',
          signal: timeout('read'),
        },
      );

      if (!isRecord(body) || !Array.isArray(body.packages) || !body.packages.every(isNonEmptyString)) {
        throw malformedApiResponse(makeMgmtError);
      }

      return body.packages;
    },

    async deletePlugin(
      name: string,
      options?: DeletePluginOptions,
    ): Promise<DeletePluginResult> {
      const json: Record<string, unknown> = {name};

      if (options?.deleteData === false) {
        json.keepData = true;
      }

      if (options?.deleteHistory !== undefined) {
        json.deleteHistory = options.deleteHistory;
      }

      if (options !== undefined) {
        json.deletePackages = options.deletePackages === true;
        json.packages = options.packages ?? [];
      }

      const body = await rest.request(
        MGMT_DELETE_URL,
        {
          method: 'POST',
          json,
          signal: timeout(options?.deletePackages === true ? 'install' : 'delete'),
        },
      );

      if (!isRecord(body) || body.ok !== true) {
        throw malformedApiResponse(makeMgmtError);
      }

      return {
        cleanup: decodeDeleteCleanupStatus(body.cleanup),
        dataKept: body.dataKept !== false,
        packages: decodePackageDeleteResults(body.packages),
        historyKept: body.historyKept === true,
      };
    },

    async restartPlugin(name: string): Promise<void> {
      await postName(MGMT_RESTART_URL, name, 'mutation');
    },

    async getRuntime(): Promise<RuntimeLimits> {
      const body = await rest.request(MGMT_RUNTIME_URL, {method: 'GET', signal: timeout('read')});
      const limits = validateRuntimeLimits(body);

      // A daemon that predates the two fields leaves the host on its own fallbacks; the capacity card still works.
      if (limits.maxUploadBytes !== undefined && limits.opkgTimeoutMs !== undefined) {
        rememberDaemonLimits({maxUploadBytes: limits.maxUploadBytes, opkgTimeoutMs: limits.opkgTimeoutMs});
      }

      return limits;
    },

    async getDeviceHardware(): Promise<{switchports: Switchports; usbPortCount: number}> {
      try {
        const body = await rest.request(MGMT_DEVICE_HARDWARE_URL, {method: 'GET', signal: timeout('read')});

        return decodeDeviceHardware(body);
      } catch {
        return {switchports: emptySwitchports(), usbPortCount: 0};
      }
    },

    async getPalette(): Promise<PaletteTokenMap | null> {
      const body = await rest.request(
        MGMT_PALETTE_URL,
        {
          method: 'GET',
          cache: 'no-store',
          signal: timeout('read'),
        },
      );

      if (
        body === null
        || typeof body !== 'object'
        || Array.isArray(body)
        || !Object.prototype.hasOwnProperty.call(body, 'palette')
      ) {
        throw new MgmtError('The device returned an unexpected palette response.', 'UNKNOWN');
      }

      return (body as {palette?: PaletteTokenMap | null}).palette ?? null;
    },

    async putPalette(palette: PaletteTokenMap): Promise<void> {
      const response = await rest.request(
        MGMT_PALETTE_URL,
        {
          method: 'PUT',
          json: palette,
          signal: timeout('mutation'),
          response: 'raw',
        },
      );

      await expectNoContent(response);
    },

    async deletePalette(): Promise<void> {
      const response = await rest.request(
        MGMT_PALETTE_URL,
        {
          method: 'DELETE',
          signal: timeout('mutation'),
          response: 'raw',
        },
      );

      await expectNoContent(response);
    },

    async getMenu(): Promise<MenuLayoutV1 | null> {
      const body = await rest.request(
        MGMT_MENU_URL,
        {
          method: 'GET',
          cache: 'no-store',
          signal: timeout('read'),
        },
      );

      if (!isRecord(body) || !Object.prototype.hasOwnProperty.call(body, 'menu')) {
        throw new MgmtError('The device returned an unexpected menu response.', 'UNKNOWN');
      }

      if (body.menu === null) {
        return null;
      }

      const layout = menuLayoutSchema.safeParse(body.menu);

      if (!layout.success) {
        throw new MgmtError('The device returned an unexpected menu response.', 'UNKNOWN');
      }

      return layout.data;
    },

    async putMenu(layout: MenuLayoutV1, options?: MenuWriteOptions): Promise<void> {
      const response = await rest.request(
        MGMT_MENU_URL,
        {
          method: 'PUT',
          json: layout,
          ...(options?.keepalive === true ? {keepalive: true} : {}),
          signal: timeout('mutation'),
          response: 'raw',
        },
      );

      await expectNoContent(response);
    },

    async deleteMenu(options?: MenuWriteOptions): Promise<void> {
      const response = await rest.request(
        MGMT_MENU_URL,
        {
          method: 'DELETE',
          ...(options?.keepalive === true ? {keepalive: true} : {}),
          signal: timeout('mutation'),
          response: 'raw',
        },
      );

      await expectNoContent(response);
    },

    async getMenuIcons(): Promise<UploadedMenuIcon[]> {
      const body = await rest.request(
        MGMT_MENU_ICONS_URL,
        {
          method: 'GET',
          cache: 'no-store',
          signal: timeout('read'),
        },
      );
      const decoded = menuIconListSchema.safeParse(body);

      if (!decoded.success) {
        throw new MgmtError('The device returned an unexpected icon list.', 'UNKNOWN');
      }

      return decoded.data.icons;
    },

    async uploadMenuIcon(name: string, svg: string): Promise<MenuIconUploadResult> {
      const response = await rest.request(
        MGMT_MENU_ICONS_URL,
        {
          method: 'POST',
          json: {name, svg},
          signal: timeout('mutation'),
          response: 'raw',
        },
      );

      if (response.status !== 200 && response.status !== 201) {
        throw new MgmtError('The device returned an unexpected response.', 'UNKNOWN');
      }

      const decoded = menuIconCreatedSchema.safeParse(await rest.parseJson(response));

      if (!decoded.success) {
        throw new MgmtError('The device returned an unexpected icon.', 'UNKNOWN');
      }

      return {icon: decoded.data.icon, created: response.status === 201};
    },

    async deleteMenuIcon(id: string): Promise<void> {
      const response = await rest.request(
        `${MGMT_MENU_ICONS_URL}/${encodeURIComponent(id)}`,
        {
          method: 'DELETE',
          signal: timeout('mutation'),
          response: 'raw',
        },
      );

      await expectNoContent(response);
    },

    async getTelemetry(): Promise<{enabled: boolean}> {
      const body = await rest.request(MGMT_TELEMETRY_URL, {method: 'GET', signal: timeout('read')});

      if (body === null || typeof body !== 'object' || typeof (body as {enabled?: unknown}).enabled !== 'boolean') {
        throw new MgmtError('The device returned an unexpected telemetry response.', 'UNKNOWN');
      }

      return {enabled: (body as {enabled: boolean}).enabled};
    },

    async setTelemetry(enabled: boolean): Promise<void> {
      const response = await rest.request(
        MGMT_TELEMETRY_URL,
        {
          method: 'PUT',
          json: {enabled},
          signal: timeout('mutation'),
          response: 'raw',
        },
      );

      await expectNoContent(response);
    },

    async getHistoryStorage(): Promise<HistoryStorageStatus> {
      const body = await rest.request(MGMT_HISTORY_URL, {method: 'GET', cache: 'no-store', signal: timeout('read')});

      return decodeWire((value) => requireDecoded(decodeHistoryStorageStatus(value)), body);
    },

    async setHistoryLimit(limitBytes: number): Promise<void> {
      await rest.request(MGMT_HISTORY_URL, {method: 'PUT', json: {limitBytes}, signal: timeout('mutation')});
    },

    async deletePluginHistory(pluginId: string): Promise<{historyKept: boolean}> {
      const body = await rest.request(
        `${MGMT_HISTORY_URL}/${encodeURIComponent(pluginId)}`,
        {method: 'DELETE', signal: timeout('mutation')},
      );

      if (!isRecord(body) || body.ok !== true) {
        throw malformedApiResponse(makeMgmtError);
      }

      return {historyKept: body.historyKept === true};
    },

    async getPluginStorageStatus(): Promise<{filled: boolean}> {
      const body = await rest.request(
        MGMT_PLUGIN_STORAGE_URL,
        {
          method: 'GET',
          cache: 'no-store',
          signal: timeout('read'),
        },
      );

      return decodeWire((value) => requireDecoded(decodePluginStorageStatus(value)), body);
    },

    async importPluginStorage(plugins: PluginStorageImport, signal?: AbortSignal): Promise<PluginStorageImportResult> {
      const body = await rest.request(
        `${MGMT_PLUGIN_STORAGE_URL}/import`,
        {
          method: 'POST',
          json: pluginStorageImportBody(plugins),
          signal: timeout('storage-write', signal),
        },
      );

      return decodeWire((value) => requireDecoded(decodePluginStorageImportResult(value)), body);
    },

    async readPluginStorage(name: string, signal?: AbortSignal): Promise<PluginStorageSnapshot> {
      const body = await rest.request(
        `${MGMT_PLUGIN_STORAGE_URL}/${encodeURIComponent(name)}`,
        {
          method: 'GET',
          cache: 'no-store',
          signal: timeout('read', signal),
        },
      );

      return decodeWire((value) => requireDecoded(decodePluginStorageSnapshot(value)), body);
    },

    async patchPluginStorage(
      name: string,
      id: string,
      operations: readonly PluginStorageOperation[],
      options?: PluginStorageWriteOptions,
    ): Promise<PluginStoragePatchResult> {
      const body = await rest.request(
        `${MGMT_PLUGIN_STORAGE_URL}/${encodeURIComponent(name)}`,
        {
          method: 'PATCH',
          json: {id, ops: operations},
          ...(options?.keepalive === true ? {keepalive: true} : {}),
          signal: timeout('storage-write', options?.signal),
        },
      );

      return decodeWire((value) => requireDecoded(decodePluginStoragePatchResult(value)), body);
    },
  };
}

export const MESSAGE_KEYS: Record<UserFacingDaemonErrorCode, string> = {
  ACTION_FAILED: 'errors.action-failed',
  ACTION_TIMEOUT: 'errors.action-timeout',
  BACKEND_ARCH_MISMATCH: 'errors.backend-arch-mismatch-no-detail',
  BACKEND_BLOCKED: 'errors.backend-blocked',
  BACKEND_BODY_TOO_LARGE: 'errors.backend-body-too-large',
  BACKEND_BUSY: 'errors.backend-busy',
  BACKEND_INCOMPATIBLE: 'errors.backend-incompatible',
  BACKEND_MAINTENANCE: 'errors.backend-maintenance',
  BACKEND_OUTPUT_TOO_LARGE: 'errors.backend-output-too-large',
  BACKEND_STARTING: 'errors.backend-starting',
  BACKEND_UNAVAILABLE: 'errors.backend-unavailable',
  BAD_GATEWAY: 'errors.bad-gateway',
  BAD_REQUEST: 'errors.bad-request',
  BODY_TOO_LARGE: 'errors.body-too-large',
  CONFLICT: 'errors.conflict',
  CONTROLLER_SESSION_UNAVAILABLE: 'errors.controller-session-unavailable',
  CSRF_REQUIRED: 'errors.csrf-required',
  DEPENDENCY_CONFLICT: 'errors.dependency-conflict',
  DISABLED: 'errors.disabled',
  INTERNAL: 'errors.internal',
  INVALID_PACKAGE_NAME: 'errors.invalid-package-name',
  INVALID_SERVICE_NAME: 'errors.invalid-service-name',
  INVALID_ZIP: 'errors.invalid-zip',
  MANIFEST_INVALID: 'errors.invalid-manifest',
  MANIFEST_MISSING: 'errors.manifest-missing',
  NOT_APPROVED: 'errors.not-approved',
  NOT_FOUND: 'errors.not-found',
  OPKG_BUSY: 'errors.opkg-busy',
  OPKG_FAILED: 'errors.opkg-failed',
  OPKG_UNAVAILABLE: 'errors.opkg-unavailable',
  PROTECTED_PACKAGE: 'errors.protected-package',
  PROTECTED_SERVICE: 'errors.protected-service',
  RCI_AUTH_MODE_MISMATCH: 'errors.rci-auth-mode-mismatch',
  RCI_DEVICE_UNREACHABLE: 'errors.rci-device-unreachable',
  RCI_FIRMWARE_UNSUPPORTED: 'errors.rci-firmware-unsupported',
  RCI_SOCKET_START_FAILED: 'errors.rci-socket-start-failed',
  RCI_TOKEN_INVALID: 'errors.rci-token-invalid',
  REPOSITORY_ARCHIVE_MISMATCH: 'errors.repository-archive-mismatch',
  REPOSITORY_DOWNLOAD_FAILED: 'errors.repository-download-failed',
  REPOSITORY_INCOMPATIBLE: 'errors.repository-incompatible',
  REPOSITORY_NOT_CONFIGURED: 'errors.repository-not-configured',
  REPOSITORY_UNAVAILABLE: 'errors.repository-unavailable',
  REPOSITORY_VERSION_NOT_FOUND: 'errors.repository-version-not-found',
  REQUEST_TIMEOUT: 'errors.request-timeout',
  ROUTE_NOT_FOUND: 'errors.route-not-found',
  SCRIPT_FAILED: 'errors.script-failed',
  SCRIPT_TIMEOUT: 'errors.script-timeout',
  SELF_UPDATE_FAILED: 'errors.self-update-failed',
  SELF_UPDATE_NOT_AVAILABLE: 'errors.self-update-not-available',
  SELF_UPDATE_ROLLBACK_UNAVAILABLE: 'errors.self-update-rollback-unavailable',
  SERVICE_CAPACITY_EXCEEDED: 'errors.service-capacity',
  SERVICE_UNAVAILABLE: 'errors.service-unavailable',
  SERVER_BUSY: 'errors.server-busy',
  STORAGE_FULL: 'errors.storage-full',
  UNAUTHORIZED: 'errors.unauthorized',
  UNKNOWN: 'errors.unknown',
  UNSUPPORTED_MANIFEST_VERSION: 'errors.unsupported-manifest-version',
  UPLOAD_TOO_LARGE: 'errors.upload-too-large',
};

export function messageForError(
  error: unknown,
  hostT: (key: string, values?: Record<string, unknown>) => string,
  getUploadLimitLabel: () => string,
): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return hostT('errors.device-timeout');
  }

  if (error instanceof MgmtError) {
    if (error.code === 'MANIFEST_INVALID') {
      return isNonEmptyString(error.detail)
        ? `${hostT('errors.invalid-manifest')}: ${error.detail}`
        : hostT('errors.invalid-manifest');
    }

    // The detail is part of the sentence: appended after a colon it would read as part of the suggested command.
    if (error.code === 'BACKEND_ARCH_MISMATCH') {
      return isNonEmptyString(error.detail)
        ? hostT('errors.backend-arch-mismatch', {detail: error.detail})
        : hostT('errors.backend-arch-mismatch-no-detail');
    }

    const messageKey = MESSAGE_KEYS[error.code as UserFacingDaemonErrorCode];
    const message = messageKey === undefined
      ? error.message
      : hostT(
        messageKey,
        error.code === 'UPLOAD_TOO_LARGE'
          ? {limit: getUploadLimitLabel()}
          : undefined,
      );

    return message || hostT('app.error');
  }

  return error instanceof Error ? error.message : hostT('app.error');
}
