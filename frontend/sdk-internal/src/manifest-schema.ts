// Runtime authority for the plugin manifest shape (Zod). Generation flow:
//   this file  ->  contracts/manifest/manifest.schema.json  (generated contract)
//               ->  frontend/sdk/manifest.schema.json        (editor-hint copy)
// Neither JSON file is a source of truth; regenerate with `pnpm generate-contracts`.
// manifest.ts derives its TypeScript types from this schema via z.infer — do not
// re-declare the manifest shape by hand anywhere.

import {z} from 'zod';
import type {$ZodErrorMap} from 'zod/v4/core';
import {isReservedPageRoute} from './page-routes.js';
import {isDeviceConditionCapability, pluginCapabilitySchema} from './sdk-source.js';

type StrictObjectScope = 'manifest' | 'size' | 'widget' | 'history' | 'history series' | 'history field';

const strictObjectError = (scope: StrictObjectScope): $ZodErrorMap => (issue) => {
  if (issue.code !== 'unrecognized_keys') {
    return undefined;
  }

  const key = [...issue.keys].sort()[0] ?? '<unknown>';

  return `${scope} contains unknown field "${key}"`;
};

const pluginNameSchema = z.string().regex(
  /^[a-z0-9][a-z0-9-]*$/,
  {
    message: 'name must be lowercase alphanumeric with hyphens (e.g. my-widget)',
  },
);

const safeRelativePath = (value: string): boolean => {
  return !value.startsWith('/')
    && !value.includes('..')
    && !value.includes('\\')
    && !value.split('/').some((segment) => segment === '.' || segment === '..');
};

const hasFileName = (value: string): boolean => {
  const parts = value.split('/').filter(Boolean);

  return Boolean(parts[parts.length - 1]);
};

const safeRelativePathSchema = z.string().min(1)
  .refine(safeRelativePath, {message: 'must be a safe relative path'});
const pluginEntrySchema = safeRelativePathSchema
  .refine(hasFileName, {message: 'entry must include a file name'});

const canonicalLocale = (value: string): string | undefined => {
  try {
    if (typeof Intl.getCanonicalLocales === 'function') {
      return Intl.getCanonicalLocales(value)[0];
    }

    if (typeof Intl.Locale === 'function') {
      return new Intl.Locale(value).toString();
    }
  } catch {
    // Fall through to the unsupported-runtime result below.
  }

  return undefined;
};

const localeTagSchema = z.string().min(1)
  .superRefine((value, ctx) => {
    const canonical = canonicalLocale(value);

    if (canonical === undefined) {
      ctx.addIssue({code: 'custom', message: 'must be a valid BCP-47 locale tag'});
    } else if (canonical !== value) {
      ctx.addIssue({code: 'custom', message: `must use canonical BCP-47 spelling (${canonical})`});
    }
  });
// The first broken rule wins, so the manifest validators of both languages report the same single message.
const iconPathMessage = (value: string): string | undefined => {
  // An empty segment (`assets//icon.svg`) is stored as `assets/icon.svg`, and the daemon answers 404 for the name
  // with the empty segment, so such an icon could never load. The empty string is the one-segment case.
  if (!safeRelativePath(value) || value.split('/').includes('')) {
    return 'icon must be a safe relative path';
  }

  if (!value.endsWith('.svg')) {
    return 'icon path must end with .svg';
  }

  // The daemon answers 404 for the backend folder, so a file there could never load.
  if (value.startsWith('backend/')) {
    return 'icon must not be inside backend/';
  }

  return undefined;
};
const iconPathSchema = z.string()
  .superRefine((value, ctx) => {
    const message = iconPathMessage(value);

    if (message !== undefined) {
      ctx.addIssue({code: 'custom', message});
    }
  });
const catalogPathSchema = safeRelativePathSchema
  .refine((value) => value.endsWith('.json'), {message: 'catalog path must end with .json'});
const i18nSchema = z.object({
  defaultLocale: localeTagSchema,
  locales: z.record(z.string(), catalogPathSchema),
}).strict()
  .superRefine((i18n, ctx) => {
    const localeKeys = Object.keys(i18n.locales);

    if (localeKeys.length === 0) {
      ctx.addIssue({code: 'custom', path: ['locales'], message: 'locales must contain at least one locale'});
    }

    const canonicalKeys = new Map<string, string>();

    for (const key of localeKeys) {
      const canonical = canonicalLocale(key);

      if (canonical === undefined) {
        ctx.addIssue({code: 'custom', path: ['locales', key], message: 'must be a valid BCP-47 locale tag'});

        continue;
      }

      if (canonical !== key) {
        ctx.addIssue({
          code: 'custom',
          path: ['locales', key],
          message: `must use canonical BCP-47 spelling (${canonical})`,
        });
      }

      const previousKey = canonicalKeys.get(canonical);

      if (previousKey !== undefined && previousKey !== key) {
        ctx.addIssue({
          code: 'custom',
          path: ['locales', key],
          message: `canonical locale collides with ${previousKey}`,
        });
      } else {
        canonicalKeys.set(canonical, key);
      }
    }

    const canonicalDefault = canonicalLocale(i18n.defaultLocale);

    if (canonicalDefault !== undefined && !canonicalKeys.has(canonicalDefault)) {
      ctx.addIssue({code: 'custom', path: ['defaultLocale'], message: 'defaultLocale must be present in locales'});
    }
  });

const RUNTIME_NATIVE_STANDALONE = 'native-standalone';
const RUNTIME_NATIVE_GUEST = 'native-guest';
const RUNTIME_EMBEDDED_LUA = 'embedded-lua';

/** Values backend.runtime accepts. Shared with Go via `pnpm generate-contracts`. */
export const BACKEND_RUNTIMES = [
  RUNTIME_NATIVE_STANDALONE,
  RUNTIME_NATIVE_GUEST,
  RUNTIME_EMBEDDED_LUA,
] as const;

const TRANSPORT_HTTP = 'http';
const TRANSPORT_WEBSOCKET = 'websocket';

/** Values backend.routes[].transport accepts. Shared with Go via `pnpm generate-contracts`. */
export const BACKEND_TRANSPORTS = [TRANSPORT_HTTP, TRANSPORT_WEBSOCKET] as const;

const ACCESS_SESSION = 'session';
const ACCESS_PUBLIC = 'public';

/** Values backend.routes[].access accepts. Shared with Go via `pnpm generate-contracts`. */
export const BACKEND_ACCESSES = [ACCESS_SESSION, ACCESS_PUBLIC] as const;

const packageSchema = z.string().regex(/^[a-z0-9][a-z0-9+_.-]*$/);
const accessSchema = z.enum(BACKEND_ACCESSES).default(ACCESS_SESSION);
const methodSchema = z.string()
  .transform((method) => method.toUpperCase())
  .pipe(z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']));

// Decode one layer before checking route names. Reject encoded/double-encoded
// separators, dot segments, and the daemon-reserved namespace.
const safeBackendRoutePath = (value: string): boolean => {
  if (
    value.length === 0 || value.startsWith('/') || value.includes('\\') || value.includes('?') || value.includes('#')
  ) {
    return false;
  }

  let decoded: string;

  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }

  if (decoded !== value || decoded.includes('%') || decoded.startsWith('/') || decoded.includes('\\')) {
    return false;
  }

  const segments = decoded.split('/');

  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    && segments[0] !== '_mndw';
};

const commandSchema = safeRelativePathSchema
  .regex(/^backend\//, {message: 'command must start with backend/'})
  .refine(hasFileName, {message: 'command must include a file name'})
  .refine(
    (command) => {
      return !command.split('/').some((segment) => segment === '.' || segment === '..');
    },
    {message: 'command must not contain dot segments'},
  );

const literalArgumentSchema = z.string()
  .min(1)
  .refine(
    (value) => {
      return [...value].every((character) => {
        const codePoint = character.codePointAt(0) ?? 0;

        return codePoint > 0x1f && codePoint !== 0x7f;
      });
    },
    {message: 'args must not contain control characters'},
  );

// Ceilings the plugin host enforces; the manifest refuses a larger value instead of the host failing the start.
const MAX_ROUTE_BODY_BYTES = 1_048_576;
// A WebSocket message costs its length plus 64 bytes of the 4 MiB frame payload.
const MAX_ROUTE_MESSAGE_BYTES = 4_194_304 - 64;

const routeLimitSchema = (ceiling: number): z.ZodNumber => {
  return z.number().int()
    .min(1)
    .max(ceiling);
};

const httpRouteSchema = z.object({
  id: z.string().min(1),
  transport: z.literal(TRANSPORT_HTTP),
  method: methodSchema,
  path: z.string().refine(safeBackendRoutePath, {message: 'path must be canonical and safe'}),
  access: accessSchema,
  maxBodyBytes: routeLimitSchema(MAX_ROUTE_BODY_BYTES).optional()
    .describe(
      'Largest request body the route accepts, in bytes, at most 1 MiB. Absent means the daemon-wide request limit, 1 MiB by default.',
    ),
  maxMessageBytes: z.never({error: 'maxMessageBytes is only for WebSocket routes'}).optional(),
});

const websocketRouteSchema = z.object({
  id: z.string().min(1),
  transport: z.literal(TRANSPORT_WEBSOCKET),
  path: z.string().refine(safeBackendRoutePath, {message: 'path must be canonical and safe'}),
  access: accessSchema,
  protocols: z.array(z.string().min(1)).optional(),
  maxMessageBytes: routeLimitSchema(MAX_ROUTE_MESSAGE_BYTES).optional()
    .describe(
      'Largest message a browser may send on the route, in bytes. Absent means 64 KiB for "native-guest" and "embedded-lua" backends and 32 MiB for "native-standalone" ones.',
    ),
  maxBodyBytes: z.never({error: 'maxBodyBytes is only for HTTP routes'}).optional(),
});

const execRouteSchema = httpRouteSchema.extend({command: commandSchema});

const validateRoutes = <T extends {id: string; transport: string; path: string; method?: string; access?: string}>(
  routes: T[],
  ctx: z.RefinementCtx,
): void => {
  const ids = routes.map((route) => route.id);

  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({code: 'custom', message: 'backend.routes contains duplicate id'});
  }

  const tuples = routes.map((route) => {
    return route.transport === TRANSPORT_HTTP
      ? `${route.transport}:${route.method}:${route.path}`
      : `${route.transport}:${route.path}`;
  });

  if (new Set(tuples).size !== tuples.length) {
    ctx.addIssue({code: 'custom', message: 'backend.routes contains duplicate route tuple'});
  }

  for (const route of routes) {
    if (
      route.transport === TRANSPORT_HTTP && route.access === ACCESS_PUBLIC
      && !['GET', 'HEAD'].includes(route.method ?? '')
    ) {
      ctx.addIssue({code: 'custom', message: 'public HTTP routes may only use GET or HEAD'});
    }
  }
};

// The same path rules as a command. The file is run once when the plugin is deleted together with its data.
const removeCommandSchema = commandSchema.describe(
  'A script the daemon runs once, for at most 20 seconds, when the plugin is deleted together with its data, after the backend has stopped. It undoes changes the plugin made on the device. It must start with #! or be a binary for the device. Failure never stops the delete. An mndw version that does not know this field refuses the plugin.',
);

const execBackendSchema = z.object({
  kind: z.literal('exec'),
  packages: z.array(packageSchema).optional(),
  removeCommand: removeCommandSchema.optional(),
  routes: z.array(execRouteSchema).default([])
    .describe('HTTP routes. May be empty or absent only when removeCommand is declared.'),
}).strict()
  .superRefine((backend, ctx) => {
    if (backend.routes.length === 0 && backend.removeCommand === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'backend.routes must contain at least one route unless backend.removeCommand is declared',
        path: ['routes'],
      });
    }

    validateRoutes(backend.routes, ctx);
  });

const hostServiceNameSchema = z.string().regex(
  /^[a-z][a-z0-9]*$/,
  {
    message: 'hostServices names must match ^[a-z][a-z0-9]*$',
  },
);

// Syntax only: a name or a version this release does not know is valid here, so a plugin that needs a later
// service can be reported as incompatible by the daemon instead of invalid.
const hostServicesSchema = z.record(
  hostServiceNameSchema,
  z.number().int()
    .positive(),
);

/** Runtime names for a service backend; the management list's decoder reuses them. */
export const backendRuntimeSchema = z.enum(
  BACKEND_RUNTIMES,
  {
    error: 'backend.runtime must be \'native-standalone\', \'native-guest\', or \'embedded-lua\'',
  },
);

const serviceBackendSchema = z.object({
  kind: z.literal('service'),
  protocolVersion: z.number().int()
    .positive(),
  runtime: backendRuntimeSchema.optional()
    .describe(
      'Who runs the command: "native-standalone" runs in its own process, "native-guest" runs in the plugin host, and "embedded-lua" runs a Lua script in the plugin host. Omitting runtime means "native-standalone".',
    ),
  hostServices: hostServicesSchema.optional()
    .describe(
      'Host services the backend calls and the lowest version of each. Core version 1 is implied when omitted. Allowed only for "native-guest" and "embedded-lua".',
    ),
  command: commandSchema,
  args: z.array(literalArgumentSchema).optional(),
  packages: z.array(packageSchema).optional(),
  removeCommand: removeCommandSchema.optional(),
  routes: z.array(z.discriminatedUnion('transport', [httpRouteSchema, websocketRouteSchema])).min(
    1,
    {
      message: 'backend.routes must contain at least one route',
    },
  ),
}).strict()
  .superRefine((backend, ctx) => {
    validateRoutes(backend.routes, ctx);

    const runtime = backend.runtime ?? RUNTIME_NATIVE_STANDALONE;

    if (runtime === RUNTIME_NATIVE_STANDALONE) {
      if (backend.hostServices !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'backend.hostServices is not allowed when backend.runtime is native-standalone',
          path: ['hostServices'],
        });
      }
    }

    if (runtime === RUNTIME_EMBEDDED_LUA && !backend.command.endsWith('.lua')) {
      ctx.addIssue({
        code: 'custom',
        message: 'backend.command must be a .lua file when runtime is embedded-lua',
        path: ['command'],
      });
    }
  });

const backendSchema = z.discriminatedUnion('kind', [execBackendSchema, serviceBackendSchema]);

const HISTORY_KIND_GAUGE = 'gauge';
const HISTORY_KIND_COUNTER = 'counter';
const HISTORY_KIND_EVENT = 'event';

/** Values history.series[].kind accepts. */
export const HISTORY_SERIES_KINDS = [HISTORY_KIND_GAUGE, HISTORY_KIND_COUNTER, HISTORY_KIND_EVENT] as const;

/** Values history.series[].step accepts: the base bucket of a gauge or counter series. */
export const HISTORY_STEPS = ['1m', '5m'] as const;

// Limits of the daemon's history store, in v1. The daemon's manifest validator holds the same numbers.
const MAX_HISTORY_SERIES = 16;
const MAX_HISTORY_FIELDS = 8;
const MAX_HISTORY_EVENT_TYPES = 32;
const MAX_HISTORY_KEYS = 1024;
const MAX_HISTORY_UNIT_LENGTH = 16;

const historyIdSchema = z.string().regex(
  /^[a-z][a-z0-9-]{0,31}$/,
  {
    message: 'must start with a lowercase letter and contain only lowercase letters, digits and hyphens (up to 32)',
  },
);

const historyFieldNameSchema = z.string().regex(
  /^[a-z][a-z0-9_]{0,31}$/,
  {
    message: 'must start with a lowercase letter and contain only lowercase letters, digits and underscores (up to 32)',
  },
);

const historyFieldSchema = z.object(
  {
    name: historyFieldNameSchema.describe('Field name, for example "rx". Unique within the series.'),
    unit: z.string()
      .refine(
        (value) => {
          const codePointCount = Array.from(value).length;

          return codePointCount >= 1 && codePointCount <= MAX_HISTORY_UNIT_LENGTH;
        },
        {message: `unit must contain between 1 and ${MAX_HISTORY_UNIT_LENGTH} Unicode code points`},
      )
      .meta({minLength: 1, maxLength: MAX_HISTORY_UNIT_LENGTH})
      .optional()
      .describe('Free-text unit label, for example "ms" or "bytes".'),
  },
  {error: strictObjectError('history field')},
).strict();

const historyFieldsSchema = z.array(historyFieldSchema)
  .min(1, {message: 'a series must declare at least one field'})
  .max(MAX_HISTORY_FIELDS, {message: `a series may declare at most ${MAX_HISTORY_FIELDS} fields`})
  .superRefine((fields, ctx) => {
    const names = fields.map((field) => field.name);

    if (new Set(names).size !== names.length) {
      ctx.addIssue({code: 'custom', message: 'history series contains duplicate field name'});
    }
  });

const historyKeyFields = {
  keyed: z.boolean().optional()
    .describe('Whether the series keeps one row per key, for example per client MAC.'),
  maxKeys: z.number().int()
    .min(1)
    .max(MAX_HISTORY_KEYS)
    .optional()
    .describe(`Most keys the series keeps at once. Absent means 64. At most ${MAX_HISTORY_KEYS}. Needs "keyed".`),
};

const requireKeyedForMaxKeys = (
  series: {keyed?: boolean | undefined; maxKeys?: number | undefined},
  ctx: z.RefinementCtx,
): void => {
  if (series.maxKeys !== undefined && series.keyed !== true) {
    ctx.addIssue({code: 'custom', message: 'maxKeys requires keyed: true', path: ['maxKeys']});
  }
};

const historySampledFields = {
  id: historyIdSchema.describe('Series id, unique within the plugin.'),
  step: z.enum(HISTORY_STEPS).describe('Base bucket of the series: samples inside one step become one bucket.'),
  fields: historyFieldsSchema,
  ...historyKeyFields,
};

const historyGaugeSeriesSchema = z.object(
  {
    kind: z.literal(HISTORY_KIND_GAUGE).describe(
      'The plugin writes the current value; buckets keep avg, min, max, last and count.',
    ),
    ...historySampledFields,
  },
  {error: strictObjectError('history series')},
).strict()
  .superRefine(requireKeyedForMaxKeys);

const historyCounterSeriesSchema = z.object(
  {
    kind: z.literal(HISTORY_KIND_COUNTER).describe(
      'The plugin writes a cumulative value; buckets keep the sum of deltas.',
    ),
    ...historySampledFields,
  },
  {error: strictObjectError('history series')},
).strict()
  .superRefine(requireKeyedForMaxKeys);

const historyEventSeriesSchema = z.object(
  {
    kind: z.literal(HISTORY_KIND_EVENT).describe('The plugin writes single records; they are kept as they are.'),
    id: historyIdSchema.describe('Series id, unique within the plugin.'),
    types: z.array(historyIdSchema)
      .min(1, {message: 'an event series must declare at least one type'})
      .max(
        MAX_HISTORY_EVENT_TYPES,
        {
          message: `an event series may declare at most ${MAX_HISTORY_EVENT_TYPES} types`,
        },
      )
      .superRefine((types, ctx) => {
        if (new Set(types).size !== types.length) {
          ctx.addIssue({code: 'custom', message: 'history series contains duplicate event type'});
        }
      })
      .describe('Event types the plugin may write.'),
  },
  {error: strictObjectError('history series')},
).strict();

const historySeriesSchema = z.discriminatedUnion(
  'kind',
  [
    historyGaugeSeriesSchema,
    historyCounterSeriesSchema,
    historyEventSeriesSchema,
  ],
);

const historySchema = z.object(
  {
    series: z.array(historySeriesSchema)
      .min(1, {message: 'history.series must contain at least one series'})
      .max(MAX_HISTORY_SERIES, {message: `history.series may contain at most ${MAX_HISTORY_SERIES} series`})
      .superRefine((series, ctx) => {
        const ids = series.map((entry) => entry.id);

        if (new Set(ids).size !== ids.length) {
          ctx.addIssue({code: 'custom', message: 'history.series contains duplicate id'});
        }
      }),
  },
  {error: strictObjectError('history')},
).strict();

const gridColumns = z.number()
  .int({message: 'gridColumns must be an integer'})
  .min(1, {message: 'gridColumns must be at least 1'})
  .max(12, {message: 'gridColumns must be at most 12'});
const gridRows = z.number().int()
  .positive();
const versionSchema = z.literal(1).describe('Manifest format version. Must be 1.');
const nameSchema = pluginNameSchema.describe('Unique plugin id used as the on-disk folder and URL segment.');
const versionField = z.string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    {
      message: 'version must be valid SemVer (for example, 1.2.3)',
    },
  )
  .describe('Semantic version of this plugin.');
const labelField = z.string().min(1)
  .describe('Human-readable name shown in the dashboard or navigation.');
// A delete-dialog note is a short hint, not documentation; the cap keeps the confirmation readable and the list small.
export const REMOVAL_NOTE_MAX_LENGTH = 400;
const removalNoteField = z.string()
  .refine(
    (value) => {
      const codePointCount = Array.from(value).length;

      return codePointCount >= 1 && codePointCount <= REMOVAL_NOTE_MAX_LENGTH;
    },
    {
      message: `Removal note must contain between 1 and ${REMOVAL_NOTE_MAX_LENGTH} Unicode code points.`,
    },
  )
  .meta({minLength: 1, maxLength: REMOVAL_NOTE_MAX_LENGTH})
  .describe('Optional plain-text note shown in the delete dialog about device settings the plugin changed.');
const descriptionField = z.string()
  .refine(
    (value) => {
      const codePointCount = Array.from(value).length;

      return codePointCount >= 1 && codePointCount <= 160;
    },
    {
      message: 'Description must contain between 1 and 160 Unicode code points.',
    },
  )
  .meta({minLength: 1, maxLength: 160})
  .describe('Optional plain-text description in the plugin default language.');
const entryField = pluginEntrySchema.describe('Relative path to the bundled entry module.');
const iconField = iconPathSchema
  .meta({minLength: 1})
  .describe('Optional relative path to an SVG icon of at most 8192 bytes, outside backend/.');
const capabilitySchema = pluginCapabilitySchema;
const capabilitiesSchema = z.array(capabilitySchema).superRefine((capabilities, ctx) => {
  if (new Set(capabilities).size !== capabilities.length) {
    ctx.addIssue({code: 'custom', message: 'capabilities contains duplicate capability'});
  }

  const execCapabilities = capabilities.filter((capability) => capability.startsWith('exec:'));

  if (execCapabilities.length > 1) {
    ctx.addIssue({code: 'custom', message: 'capabilities may contain only one exec capability'});
  }

  for (const execCapability of execCapabilities) {
    const names = execCapability.slice('exec:'.length).split(',')
      .filter((name) => name !== '*');

    if (names.length > 32) {
      ctx.addIssue({code: 'custom', message: 'exec capability may declare at most 32 names'});
    }

    const seenNames = new Set<string>();
    const duplicateName = names.find((name) => {
      if (seenNames.has(name)) {
        return true;
      }

      seenNames.add(name);

      return false;
    });

    if (duplicateName !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `exec capability contains duplicate name "${duplicateName}"`,
      });
    }
  }
});

const sizeSchema = z.object(
  {
    w: gridColumns,
    h: gridRows,
    minW: gridColumns.optional(),
    minH: gridRows.optional(),
  },
  {error: strictObjectError('size')},
).strict()
  .refine(
    (size) => size.minW === undefined || size.minW <= size.w,
    {
      message: 'size.minW must be less than or equal to size.w',
      path: ['minW'],
    },
  )
  .refine(
    (size) => size.minH === undefined || size.minH <= size.h,
    {
      message: 'size.minH must be less than or equal to size.h',
      path: ['minH'],
    },
  );

const pageRouteSchema = z.string().regex(/^\/[^/?#*]+$/)
  .refine((route) => !isReservedPageRoute(route), {message: 'route is reserved by the host'});

const baseFields = {
  $schema: z.string({error: '$schema must be a string'})
    .optional()
    .describe('JSON Schema editor hint for this manifest.'),
  manifestVersion: versionSchema,
  name: nameSchema,
  version: versionField,
  label: labelField,
  description: descriptionField.optional(),
  removalNote: removalNoteField.optional(),
  entry: entryField,
  icon: iconField.optional(),
  capabilities: capabilitiesSchema.optional(),
  i18n: i18nSchema.optional(),
  backend: backendSchema.optional(),
  history: historySchema.optional()
    .describe('Series of long history the plugin backend records on the device. Needs a service backend.'),
};

// A device condition gates only a service backend: mndwd evaluates activation gates for service backends, and the host
// loader skips a plugin by the blockers those gates report. On any other plugin it would gate nothing.
const requireServiceBackendForDeviceConditions = (
  manifest: {capabilities?: readonly string[] | undefined; backend?: {kind: string} | undefined},
  ctx: z.RefinementCtx,
): void => {
  for (const capability of manifest.capabilities ?? []) {
    if (isDeviceConditionCapability(capability) && manifest.backend?.kind !== 'service') {
      ctx.addIssue({
        code: 'custom',
        message: `capability "${capability}" requires a service backend`,
        path: ['capabilities'],
      });
    }
  }
};

// Only a service backend runs for long enough to record: an exec backend lives for one request. Every service
// runtime may declare history, the hosted ones through a host service.
const requireServiceBackendForHistory = (
  manifest: {history?: unknown; backend?: {kind: string} | undefined},
  ctx: z.RefinementCtx,
): void => {
  if (manifest.history !== undefined && manifest.backend?.kind !== 'service') {
    ctx.addIssue({code: 'custom', message: 'history requires a service backend', path: ['history']});
  }
};

const widgetManifestSchema = z.object(
  {
    ...baseFields,
    type: z.literal('widget'),
    size: sizeSchema,
  },
  {error: strictObjectError('manifest')},
).strict()
  .superRefine(requireServiceBackendForDeviceConditions)
  .superRefine(requireServiceBackendForHistory);

const pageWidgetSchema = z.object(
  {
    size: sizeSchema,
  },
  {error: strictObjectError('widget')},
).strict()
  .optional();

const pageManifestSchema = z.object(
  {
    ...baseFields,
    type: z.literal('page'),
    route: pageRouteSchema,
    frame: z.boolean().optional()
      .describe('Whether the host renders a frame around the page.'),
    widget: pageWidgetSchema,
  },
  {error: strictObjectError('manifest')},
).strict()
  .superRefine(requireServiceBackendForDeviceConditions)
  .superRefine(requireServiceBackendForHistory);

export const pluginManifestSchema = z.discriminatedUnion('type', [widgetManifestSchema, pageManifestSchema]);

export type PluginBackendAccessOutput = z.infer<typeof accessSchema>;
export type PluginBackendMethodOutput = z.infer<typeof methodSchema>;
export type PluginCapabilityOutput = z.infer<typeof capabilitySchema>;
export type PluginHttpRouteOutput = z.infer<typeof httpRouteSchema>;
export type PluginWebSocketRouteOutput = z.infer<typeof websocketRouteSchema>;
export type PluginExecRouteOutput = z.infer<typeof execRouteSchema>;
export type PluginExecBackendOutput = z.infer<typeof execBackendSchema>;
export type PluginServiceBackendOutput = z.infer<typeof serviceBackendSchema>;
export type PluginBackendOutput = z.infer<typeof backendSchema>;
export type PluginHistoryOutput = z.infer<typeof historySchema>;
export type PluginHistorySeriesOutput = z.infer<typeof historySeriesSchema>;
export type WidgetSizeOutput = z.infer<typeof sizeSchema>;
export type PluginManifestInput = z.input<typeof pluginManifestSchema>;

type OmitEditorSchema<T> = T extends unknown ? Omit<T, '$schema'> : never;

export type PluginManifestOutput = OmitEditorSchema<z.infer<typeof pluginManifestSchema>>;
