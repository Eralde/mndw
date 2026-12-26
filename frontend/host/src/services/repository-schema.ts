import {z} from 'zod';

const resultSchema = z.enum([
  'never',
  'ok',
  'not-configured',
  'unreachable',
  'tls-roots-missing',
  'clock-not-set',
  'bad-signature',
  'invalid',
  'unsupported-format',
  'older-than-seen',
]);
const compatibilitySchema = z.enum([
  'ok',
  'built-for-older-mndw',
  'needs-newer-mndw',
  'no-archive-for-this-device',
]);
const archiveTargetSchema = z.enum(['aarch64', 'mips', 'mipsel', 'any']);
const installStateSchema = z.enum([
  'not-installed',
  'installed',
  'installed-from-file',
  'other-repository',
  'builtin',
]);

// The contract's time shape: UTC, whole seconds, a literal Z. A value that is not a time would throw in the formatter.
const timeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/).refine((value) => {
  return !Number.isNaN(Date.parse(value));
});
const levelSchema = z.string().regex(/^(0|0\.\d+|[1-9]\d*)$/);
const keyIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;

const statusSchema = z.object({
  address: z.string().nullable(),
  keyId: keyIdSchema.nullable(),
  isDefault: z.boolean(),
  checkedAt: timeSchema.nullable(),
  expiresAt: timeSchema.nullable(),
  result: resultSchema,
  stale: z.boolean(),
});

const catalogTextSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
});

const catalogPluginSchema = z.object({
  name: z.string(),
  author: z.object({id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/), name: z.string()}),
  source: z.string(),
  license: z.string(),
  version: z.string(),
  mndw: z.string(),
  // Other locales are allowed; the host picks its own and falls back to English.
  texts: z.record(z.string(), catalogTextSchema).refine((texts) => 'en' in texts && 'ru' in texts),
  archive: z.object({
    target: archiveTargetSchema,
    path: z.string(),
    size: z.number().int().min(1).max(MAX_ARCHIVE_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }).nullable(),
  compatibility: compatibilitySchema,
  installState: installStateSchema,
  installedVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
  /** Each mndw level with an installable version of the plugin for this device, oldest first. */
  levels: z.array(levelSchema),
}).superRefine((row, context) => {
  const issue = (message: string): void => context.addIssue({code: 'custom', message});

  if ((row.archive === null) !== (row.compatibility === 'no-archive-for-this-device')) {
    issue('archive is null exactly when there is no archive for this device');
  }

  if ((row.installedVersion === null) !== (row.installState === 'not-installed' || row.installState === 'builtin')) {
    issue('installedVersion is null exactly when the plugin is not installed or is built in');
  }

  if (row.updateAvailable && row.installState !== 'installed') {
    issue('an update is offered only for a plugin installed from this repository');
  }
});

const catalogSchema = z.object({
  checkedAt: timeSchema.nullable(),
  expiresAt: timeSchema.nullable(),
  stale: z.boolean(),
  result: resultSchema,
  plugins: z.array(catalogPluginSchema),
});

export type RepositoryResult = z.infer<typeof resultSchema>;
export type RepositoryCompatibility = z.infer<typeof compatibilitySchema>;
export type RepositoryInstallState = z.infer<typeof installStateSchema>;
export type RepositoryStatus = z.infer<typeof statusSchema>;
export type RepositoryCatalogPlugin = z.infer<typeof catalogPluginSchema>;
export type RepositoryCatalog = z.infer<typeof catalogSchema>;

/** Wire enums pinned against `contracts/mgmt/fixtures/repository-enums.json`. */
export const repositoryWireEnumSchemas = {
  results: resultSchema,
  compatibility: compatibilitySchema,
  archiveTargets: archiveTargetSchema,
  installStates: installStateSchema,
} as const;

/** The decoder for the status object that `POST /api/mgmt/repository/refresh` answers. */
export const decodeRepositoryStatus = (json: unknown): RepositoryStatus => statusSchema.parse(json);

/** The decoder for the `GET /api/mgmt/repository/catalog` payload. */
export const decodeRepositoryCatalog = (json: unknown): RepositoryCatalog => catalogSchema.parse(json);
