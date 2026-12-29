import {type PluginManifestOutput, pluginManifestSchema} from './manifest-schema.js';
import type {ZodIssue} from 'zod';

const REMOVED_MANIFEST_KEYS: Readonly<Record<string, string>> = {
  permissions: 'permissions was renamed to capabilities in 0.3',
  fixedHeight: 'fixedHeight was removed in 0.3',
};

const ROUTE_FIELDS = [
  'id',
  'transport',
  'method',
  'path',
  'access',
  'command',
  'protocols',
  'maxBodyBytes',
  'maxMessageBytes',
] as const;

function foldAsciiFieldName(value: string): string {
  return value.toLowerCase().replaceAll('ſ', 's');
}

export class ManifestValidationError extends Error {
  public readonly issues: readonly {path: string; message: string}[];

  constructor(pluginName: string, issues: readonly ZodIssue[]) {
    const formattedIssues = issues.map((issue) => {
      const issuePath = issue.code === 'unrecognized_keys'
        ? [...issue.path, [...issue.keys].sort()[0] ?? '<unknown>']
        : issue.path;
      const path = issuePath.length === 0 ? '<root>' : issuePath.join('.');

      return {path, message: issue.message};
    });
    const reason = formattedIssues.map((issue) => `${issue.path}: ${issue.message}`).join('; ');

    super(`Invalid manifest for "${pluginName}": ${reason}`);

    this.issues = formattedIssues;
  }
}

function rejectWrongRouteFieldCase(record: Record<string, unknown>, pluginName: string): void {
  const backend = record.backend as {routes?: unknown} | null | undefined;
  const routes = backend?.routes;

  if (!Array.isArray(routes)) {
    return;
  }

  for (let index = 0; index < routes.length; index += 1) {
    const route: unknown = routes[index];

    if (typeof route !== 'object' || route === null || Array.isArray(route)) {
      continue;
    }

    for (const key of Object.keys(route)) {
      const folded = foldAsciiFieldName(key);
      const field = ROUTE_FIELDS.find((known) => known === folded);

      if (field !== undefined && key !== field) {
        throw new ManifestValidationError(
          pluginName,
          [{
            code: 'custom',
            path: ['backend', 'routes', index, key],
            message: `uses the wrong case; use "${field}"`,
          }],
        );
      }
    }
  }
}

export function validateManifest(data: unknown): PluginManifestOutput {
  let manifestData = data;

  if (
    typeof data === 'object'
    && data !== null
    && !Array.isArray(data)
  ) {
    const record = data as Record<string, unknown>;
    const pluginName = typeof record.name === 'string' ? record.name : 'unknown';

    for (const [key, message] of Object.entries(REMOVED_MANIFEST_KEYS)) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        throw new ManifestValidationError(
          pluginName,
          [{
            code: 'custom',
            path: [key],
            message,
          }],
        );
      }
    }

    // Zod skips a `__proto__` record key before it runs the key schema, so the name rule needs a raw check.
    const hostServices = (record.backend as {hostServices?: unknown} | null | undefined)?.hostServices;

    if (
      typeof hostServices === 'object'
      && hostServices !== null
      && Object.prototype.hasOwnProperty.call(hostServices, '__proto__')
    ) {
      throw new ManifestValidationError(
        pluginName,
        [{
          code: 'custom',
          path: ['backend', 'hostServices', '__proto__'],
          message: 'backend.hostServices contains invalid service name "__proto__"',
        }],
      );
    }

    rejectWrongRouteFieldCase(record, pluginName);

    const normalized = {...record};

    if (record.type === 'page' || record.type === 'widget') {
      delete normalized[record.type === 'page' ? 'size' : 'route'];
    }

    manifestData = normalized;
  }

  const result = pluginManifestSchema.safeParse(manifestData);

  if (!result.success) {
    const pluginName = typeof data === 'object' && data !== null
      ? typeof (data as Record<string, unknown>).name === 'string'
        ? (data as Record<string, unknown>).name as string
        : 'unknown'
      : 'unknown';

    throw new ManifestValidationError(pluginName, result.error.issues);
  }

  delete result.data.$schema;

  return result.data;
}
