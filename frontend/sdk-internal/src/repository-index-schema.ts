import {z} from 'zod';

import {pluginManifestSchema} from './manifest-schema.js';

const manifestFields = pluginManifestSchema.options[0].shape;

const repositoryNameSchema = z.string().min(1);
const httpUrlSchema = z.url()
  .refine(
    (value) => value.startsWith('http://') || value.startsWith('https://'),
    {
      message: 'must be an http or https URL',
    },
  );

// A directory address: it ends with a slash so that appending a relative path cannot swallow its last segment,
// and it has no user info, query or fragment, so string joining and URL resolution give the same result.
const archiveBaseSchema = z.url().regex(
  /^https?:\/\/[^/?#@\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+\/(?:[^?#\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*\/)?$/,
  {
    message: 'must end with a slash and carry no user info, query or fragment',
  },
);

// One time form so that every reader agrees: UTC, whole seconds, a literal Z. The round trip rejects dates such as
// February 30 that a regex cannot see.
const timestampSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, {message: 'must be YYYY-MM-DDTHH:MM:SSZ', abort: true})
  .refine(
    (value) => {
      const time = new Date(value).getTime();

      return !Number.isNaN(time) && new Date(time).toISOString() === value.replace('Z', '.000Z');
    },
    {message: 'must be a real calendar time'},
  );
const sourceUrlSchema = z.url()
  .refine((value) => value.startsWith('https://'), {message: 'source must use https'});
const fingerprintSchema = z.string().regex(/^[a-f0-9]{16}$/);
const compatibilityLevelSchema = z.string().regex(/^(?:0(?:\.(?:0|[1-9]\d*))?|[1-9]\d*)$/);

// Segments of a small character set joined by slashes. `.` and `..` segments are refused in the same pattern, so a
// JSON Schema reader sees the whole rule. `%`, `?`, `#`, `:`, `\`, spaces and control characters are outside the set.
const safeArchivePathSchema = z.string().regex(
  /^(?!(?:.*\/)?\.\.?(?:\/|$))[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/,
  {message: 'archive path must be relative segments of [A-Za-z0-9._+-] without . or .. segments'},
);

const archiveSchema = z.object({
  path: safeArchivePathSchema,
  size: z.number()
    .int()
    .min(1)
    .max(10 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const archiveTargets = ['aarch64', 'mips', 'mipsel', 'any'] as const;

// A target this release does not know is ignored, so the first plugin built for a new architecture does not take the
// catalog away from older devices. At least one known target must remain.
const archivesSchema = z.object({
  aarch64: archiveSchema.optional(),
  mips: archiveSchema.optional(),
  mipsel: archiveSchema.optional(),
  any: archiveSchema.optional(),
}).superRefine((archives, ctx) => {
  const targets = archiveTargets.filter((target) => archives[target] !== undefined);

  if (targets.length === 0) {
    ctx.addIssue({code: 'custom', message: 'archives must contain at least one known target'});
  }

  if (targets.includes('any') && targets.length > 1) {
    ctx.addIssue({code: 'custom', message: 'the any archive target cannot be mixed with named targets'});
  }
});

const translatedTextSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
});

const versionSchema = z.object({
  version: manifestFields.version,
  mndw: compatibilityLevelSchema,
  publishedAt: timestampSchema,
  sourceCommit: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  manifest: z.record(z.string(), z.unknown()),
  texts: z.object({
    en: translatedTextSchema,
    ru: translatedTextSchema,
  }),
  archives: archivesSchema,
  yanked: z.object({
    reason: z.string().min(1),
    security: z.boolean(),
  }).optional(),
});

const pluginSchema = z.object({
  name: manifestFields.name,
  author: z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string().min(1),
  }),
  source: sourceUrlSchema,
  license: z.string().min(1),
  versions: z.array(versionSchema),
});

export const repositoryIndexSchema = z.object({
  formatVersion: z.literal(1),
  repository: z.object({
    name: repositoryNameSchema,
    homepage: httpUrlSchema,
    archiveBase: archiveBaseSchema.optional(),
  }),
  serial: z.number()
    .int()
    .min(1),
  generatedAt: timestampSchema,
  expiresAt: timestampSchema,
  revokedKeys: z.array(fingerprintSchema),
  plugins: z.array(pluginSchema),
}).superRefine((index, ctx) => {
  const pluginNames = new Set<string>();

  index.plugins.forEach((plugin, pluginIndex) => {
    if (pluginNames.has(plugin.name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['plugins', pluginIndex, 'name'],
        message: `duplicate plugin name "${plugin.name}"`,
      });
    }

    pluginNames.add(plugin.name);

    const versions = new Set<string>();

    plugin.versions.forEach((version, versionIndex) => {
      if (versions.has(version.version)) {
        ctx.addIssue({
          code: 'custom',
          path: ['plugins', pluginIndex, 'versions', versionIndex, 'version'],
          message: `duplicate plugin version "${version.version}"`,
        });
      }

      versions.add(version.version);
    });
  });

  if (new Set(index.revokedKeys).size !== index.revokedKeys.length) {
    ctx.addIssue({code: 'custom', path: ['revokedKeys'], message: 'revokedKeys contains duplicate key ids'});
  }
});

export type RepositoryIndex = z.infer<typeof repositoryIndexSchema>;

export type RepositoryIndexValidation =
  | {readonly status: 'ok'; readonly index: RepositoryIndex}
  | {readonly status: 'unsupported-format'; readonly formatVersion: number}
  | {readonly status: 'invalid'; readonly issues: readonly {readonly path: string; readonly message: string}[]};

/** Parses format 1 indexes while keeping unknown format versions distinct from malformed data. */
export function validateRepositoryIndex(value: unknown): RepositoryIndexValidation {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const formatVersion = (value as Record<string, unknown>).formatVersion;

    if (typeof formatVersion === 'number' && formatVersion !== 1) {
      return {status: 'unsupported-format', formatVersion};
    }
  }

  const result = repositoryIndexSchema.safeParse(value);

  if (!result.success) {
    return {
      status: 'invalid',
      issues: result.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    };
  }

  return {status: 'ok', index: result.data};
}

/** Returns the npm-caret compatibility level for an SDK version, or null when it cannot be parsed. */
export function compatibilityLevelOf(sdkVersion: string): string | null {
  const match = /^(\d+)(?:\.(\d+))?(?:[.+-]|$)/.exec(sdkVersion.trim());

  if (match === null) {
    return null;
  }

  const major = Number(match[1]);

  if (major > 0) {
    return String(major);
  }

  if (match[2] === undefined) {
    return '0';
  }

  return `0.${Number(match[2])}`;
}

/** Builds the editor and tooling JSON Schema from the Zod repository index authority. */
export function createRepositoryIndexSchemaDocument(): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(repositoryIndexSchema, {unrepresentable: 'any'});
  const allowUnknownFields = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return;
    }

    const schema = value as Record<string, unknown>;

    // An object with a value schema in `additionalProperties` is a record: that schema is the rule for its values.
    if (schema.type === 'object' && typeof schema.additionalProperties !== 'object') {
      schema.additionalProperties = true;
    }

    for (const child of Object.values(schema)) {
      allowUnknownFields(child);
    }
  };

  allowUnknownFields(jsonSchema);

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://mndw/repository-index.schema.json',
    title: 'mndw plugin repository index',
    description:
      'Signed static repository index, format 1. Generated from the Zod authority. It states the shape only: the rules '
      + 'a schema cannot say (unique plugin names, versions and revoked ids, at least one known archive target, the '
      + 'any target alone, the formatVersion check before everything else, calendar-valid times, the archive address) '
      + 'are in contracts/repository/api.md, and the fixtures in contracts/repository/fixtures/index pin them.',
    ...jsonSchema,
  };
}
