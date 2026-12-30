import {
  type BackendRouteDescriptor,
  type PluginManifestI18n,
  type WidgetSize,
  backendRuntimeSchema,
  isPersistentRciCapability,
  pluginCapabilitySchema,
} from '@mndw/sdk-internal';
import type {HostLock} from './plugin-lock.js';
import {z} from 'zod';

const sourceSchema = z.enum(['builtin', 'registry', 'upload']);
const originSchema = z.object({
  keyId: z.string().regex(/^[0-9a-f]{16}$/),
  authorId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** Display only; the device does not verify authorship by it. Records from before the field have none. */
  authorName: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const approvalSchema = z.enum(['pending', 'approved']);
const runtimeStateSchema = z.enum([
  'ready',
  'starting',
  'unavailable',
  'maintenance',
  'disabled',
  'not-approved',
  'blocked',
  'incompatible',
]);
const runtimeReasonSchema = z.enum(['backoff', 'failed', 'capacity']);
const activationBlockerReasonSchema = z.enum(['not-granted', 'prerequisite-unavailable']);
const activationBlockerPrerequisiteSchema = z.enum(['controller-token', 'router-mode', 'mws-component', 'device-mode']);
const activationBlockerSchema = z.object({
  capability: z.string(),
  reason: activationBlockerReasonSchema,
  prerequisite: activationBlockerPrerequisiteSchema.optional(),
});
const approvalReviewSchema = z.object({
  kind: z.enum(['exec', 'service']),
  packages: z.array(z.string()).optional(),
  args: z.array(z.string()).optional(),
  publicRoutes: z.array(z.string()).optional(),
  removeCommand: z.string().optional(),
  /** How many history series the plugin declares; absent when it keeps no history on the device. */
  historySeries: z.number().int().positive().optional(),
});
const grantCapabilitySchema = z.record(z.string(), z.boolean()).superRefine((grants, ctx) => {
  for (const capability of Object.keys(grants)) {
    if (!isPersistentRciCapability(capability)) {
      ctx.addIssue({code: 'custom', path: [capability], message: 'only persistent RCI capabilities may be granted'});
    }
  }
});

const routeDescriptorSchema: z.ZodType<BackendRouteDescriptor> = z.object({
  transport: z.enum(['http', 'websocket']),
  path: z.string(),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  protocols: z.array(z.string()).optional(),
});

/** Daemon wire-shape backend descriptor: the host runtime and the route map; SDK adds approval/enabled separately. */
const backendDescriptorSchema = z.object({
  // Present for every service backend; absent for exec backends.
  runtime: backendRuntimeSchema.optional(),
  // What a hosted plugin declares it needs from the plugin host, shown at approval.
  hostServices: z.record(z.string(), z.number()).optional(),
  routes: z.record(z.string(), routeDescriptorSchema),
});

const sizeSchema: z.ZodType<WidgetSize> = z.object({
  w: z.number(),
  h: z.number(),
  minW: z.number().optional(),
  minH: z.number().optional(),
});

const i18nSchema: z.ZodType<PluginManifestI18n> = z.object({
  defaultLocale: z.string(),
  locales: z.record(z.string(), z.string()),
});

/**
 * The manifest label, description and removal note translated into one declared locale, read by mndwd from the
 * plugin's catalog. Raw catalog messages; a field is absent when that catalog lacks it.
 */
const pluginNameSchema = z.object({
  label: z.string().optional(),
  description: z.string().optional(),
  removalNote: z.string().optional(),
});

/** What a hosted plugin needs that this mndwd's host lacks; `supported` is 0 when the host has no such service. */
const missingHostServiceSchema = z.object({
  // A service name.
  name: z.string(),
  required: z.number(),
  supported: z.number(),
});

const runtimeStatusSchema = z.object({
  state: runtimeStateSchema,
  reason: runtimeReasonSchema.optional(),
  restartCount: z.number(),
  consecutiveFailures: z.number(),
  startedAt: z.string().optional(),
  nextAttemptAt: z.string().optional(),
  lastExit: z.string().optional(),
  lastError: z.string().optional(),
  recentStderr: z.array(z.string()).optional(),
  requiredProtocol: z.number().optional(),
  compatible: z.boolean().optional(),
  supportedProtocols: z.array(z.number()).optional(),
  missing: z.array(missingHostServiceSchema).optional(),
}).superRefine((runtime, ctx) => {
  if (runtime.reason !== undefined && runtime.state !== 'unavailable') {
    ctx.addIssue({code: 'custom', path: ['reason'], message: 'reason only applies to unavailable backends'});
  }
});

const lockSchema: z.ZodType<HostLock> = z.object({
  sdkVersion: z.string(),
  sharedDependencies: z.record(z.string(), z.string()),
});

const baseFields = {
  name: z.string(),
  version: z.string(),
  installedAt: z.string().optional(),
  label: z.string(),
  description: z.string().optional(),
  /** Plain-text note the plugin shows in the delete dialog; markup is never rendered. */
  removalNote: z.string().optional(),
  entry: z.string(),
  /** Relative path to the plugin's SVG icon; the host builds the URL itself, as for `entry`. */
  icon: z.string().optional(),
  /** Whether the plugin ships an index.css. Absent when the daemon predates the field: the host then asks for it. */
  stylesheet: z.boolean().optional(),
  source: sourceSchema,
  origin: originSchema.optional(),
  approval: approvalSchema,
  /** Digest of a first-install archive waiting for approval; absent on legacy pending records. */
  installDigest: z.string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  enabled: z.boolean(),
  capabilities: z.array(pluginCapabilitySchema).optional(),
  capabilityGrants: grantCapabilitySchema.optional(),
  renamedFrom: z.array(z.string()).optional(),
  backend: backendDescriptorSchema,
  review: approvalReviewSchema.optional(),
  i18n: i18nSchema.optional(),
  /** Translated names keyed by a locale declared in `i18n.locales`; only locales whose catalog has a name. */
  names: z.record(z.string(), pluginNameSchema).optional(),
  // Host-populated after decode; omitted by daemon wire responses but required by the loader.
  catalogBaseUrl: z.string().optional(),
  runtime: runtimeStatusSchema.optional(),
  /**
   * Unmet activation prerequisites of an approved service backend, whatever its runtime state: all of them while it is
   * enabled, only the device conditions (router-mode, mws-component, device-mode) while it is disabled.
   */
  activationBlockers: z.array(activationBlockerSchema).optional(),
  lock: lockSchema.optional(),
};

const widgetFields = {...baseFields, type: z.literal('widget'), size: sizeSchema};
const pageFields = {...baseFields, type: z.literal('page'), route: z.string(), frame: z.boolean().optional(),
  widget: z.object({size: sizeSchema}).optional()};

/**
 * What the staged manifest would change, as mndwd compares it with the installed version. The capability lists are
 * omitted by the daemon when empty.
 */
const updateChangesSchema = z.object({
  needsApproval: z.boolean(),
  backendFiles: z.boolean(),
  otherFiles: z.boolean(),
  /** Same repository key, a different author id: the full review is forced. */
  authorChanged: z.boolean().optional(),
  /** A different repository key, or only one side comes from a repository: the full review is forced. */
  sourceChanged: z.boolean().optional(),
  backendSettings: z.array(z.string()).optional(),
  addedCapabilities: z.array(z.string()).optional(),
  removedCapabilities: z.array(z.string()).optional(),
  /** The update declares other history series than the installed version. */
  historyChanged: z.boolean().optional(),
  /** The update makes part of the recorded history unreadable or deletes it. */
  historyReset: z.boolean().optional(),
});

/**
 * The staged manifest projected like a list entry, without the running version's runtime, grants and blockers.
 * It never carries a `pendingUpdate` of its own.
 */
const stagedEntrySchema = z.discriminatedUnion('type', [z.object(widgetFields), z.object(pageFields)]).refine(
  (entry) => entry.installDigest === undefined && (entry.origin === undefined || entry.source === 'registry'),
);

const pendingUpdateSchema = z.object({
  /** The identity of the staged archive: approve and deny must send it back. */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  version: z.string(),
  uploadedAt: z.string(),
  size: z.number()
    .int()
    .nonnegative(),
  needsApproval: z.boolean(),
  changes: updateChangesSchema,
  entry: stagedEntrySchema,
});

/** The words the daemon uses to say why an update needs a review; `enums.json` pins them to the daemon. */
export const reviewReasonWords = ['capabilities', 'backend', 'author', 'source'] as const;

/** The update the stored repository index offers an approved plugin installed from the active repository. */
const repositoryUpdateSchema = z.object({
  version: z.string(),
  /** Predicted from the index manifest; the answer to staging decides. */
  reviewRequired: z.boolean(),
  /** Why, in `reviewReasonWords`. Any string is accepted: a word this page does not know must not fail the list. */
  reasons: z.array(z.string()).optional(),
});

/** The repository withdrew the installed version. */
const withdrawnSchema = z.object({
  reason: z.string().min(1),
  security: z.boolean(),
});

/**
 * Present only on an approved plugin that has a staged update waiting for the operator, and on a repository plugin
 * the stored index has something to say about.
 */
const listEntryFields = {
  pendingUpdate: pendingUpdateSchema.optional(),
  repositoryUpdate: repositoryUpdateSchema.optional(),
  withdrawn: withdrawnSchema.optional(),
};

const widgetListEntrySchema = z.object({...widgetFields, ...listEntryFields});
const pageListEntrySchema = z.object({...pageFields, ...listEntryFields});

export const pluginListEntrySchema = z.discriminatedUnion('type', [widgetListEntrySchema, pageListEntrySchema])
  .refine(
    (entry) => entry.origin === undefined || entry.source === 'registry',
  )
  .refine(
    (entry) => entry.installDigest === undefined || (entry.approval === 'pending' && entry.pendingUpdate === undefined),
  )
  .refine(
    (entry) => (entry.repositoryUpdate === undefined && entry.withdrawn === undefined) || entry.source === 'registry',
  );

export const mgmtListSchema = z.object({plugins: z.array(pluginListEntrySchema)});

/** The words the daemon uses to say why it refuses a stored manifest; `enums.json` pins them to the daemon. */
export const refusedReasonWords = ['unsupported-version', 'invalid'] as const;

/**
 * An installed plugin whose stored manifest this mndwd refuses. It is not a list entry: nothing in it comes from the
 * refused manifest, only from the daemon's record of the install (so `version` and `label` are absent in an old
 * record), and the only thing to do with it is delete it. Kept out of `mgmtListSchema` so that a problem here never
 * stops the plugins from loading.
 */
const refusedPluginSchema = z.object({
  name: z.string(),
  version: z.string().optional(),
  label: z.string().optional(),
  // Plain strings: the page uses neither, apart from telling a plugin that was never approved from the rest, and a
  // word it does not know must not cost the person the whole plugin list.
  source: z.string(),
  approval: z.string(),
  installedAt: z.string().optional(),
  reason: z.object({
    /** One of `refusedReasonWords`; any string is accepted, so a word this host does not know reads as `invalid`. */
    code: z.string(),
    /** The daemon's English sentence for the author, bounded in length. */
    detail: z.string().optional(),
  }),
});

const mgmtRefusedSchema = z.object({refused: z.array(z.unknown()).optional()});

/** Daemon wire-shape descriptor; the SDK `BackendDescriptor` is host-assembled input. */
export type PluginBackendDescriptor = z.infer<typeof backendDescriptorSchema>;
export type PluginActivationBlocker = z.infer<typeof activationBlockerSchema>;
export type PluginApprovalReview = z.infer<typeof approvalReviewSchema>;
export type PluginPendingUpdate = z.infer<typeof pendingUpdateSchema>;
export type PluginRepositoryUpdate = z.infer<typeof repositoryUpdateSchema>;
export type PluginWithdrawn = z.infer<typeof withdrawnSchema>;
export type PluginUpdateChanges = z.infer<typeof updateChangesSchema>;
export type PluginStagedEntry = z.infer<typeof stagedEntrySchema>;
export type WidgetListEntry = z.infer<typeof widgetListEntrySchema>;
export type PageListEntry = z.infer<typeof pageListEntrySchema>;
export type PluginListEntry = z.infer<typeof pluginListEntrySchema>;
export type RefusedPlugin = z.infer<typeof refusedPluginSchema>;

/** Wire enums pinned against `contracts/mgmt/fixtures/enums.json`. */
export const mgmtWireEnumSchemas = {
  source: sourceSchema,
  approval: approvalSchema,
  runtimeState: runtimeStateSchema,
  runtimeReason: runtimeReasonSchema,
  activationBlockerReason: activationBlockerReasonSchema,
  activationBlockerPrerequisite: activationBlockerPrerequisiteSchema,
} as const;

/** The single runtime decoder for the `GET /api/mgmt/list` wire payload. */
export const decodeMgmtList = (json: unknown): PluginListEntry[] => mgmtListSchema.parse(json).plugins;

/**
 * The installed plugins the daemon refuses, from the same `GET /api/mgmt/list` payload; none when the key is absent.
 * A part or an item that does not decode is left out: the plugins in the same answer are fine and must still load and
 * list, and one odd record must not hide the others.
 */
export const decodeMgmtRefused = (json: unknown): RefusedPlugin[] => {
  const decoded = mgmtRefusedSchema.safeParse(json);

  if (!decoded.success) {
    return [];
  }

  const items: RefusedPlugin[] = [];

  for (const item of decoded.data.refused ?? []) {
    const plugin = refusedPluginSchema.safeParse(item);

    if (plugin.success) {
      items.push(plugin.data);
    }
  }

  return items;
};

/** The single runtime decoder for list-shaped management mutation responses. */
export const decodeMgmtListEntry = (json: unknown): PluginListEntry => pluginListEntrySchema.parse(json);
