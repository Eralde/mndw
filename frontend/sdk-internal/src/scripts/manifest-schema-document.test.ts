import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {createManifestSchemaDocument} from './manifest-schema-document.js';

interface Schema {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  propertyNames?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
  not?: Schema;
}

const typeOf = (value: unknown): string => {
  if (value === null) {
    return 'null';
  }

  if (Array.isArray(value)) {
    return 'array';
  }

  return Number.isInteger(value) ? 'integer' : typeof value;
};

const typeMatches = (schemaType: string, value: unknown): boolean => {
  const actual = typeOf(value);

  return schemaType === actual || (schemaType === 'number' && actual === 'integer');
};

const scalarProblem = (schema: Schema, value: unknown): string | undefined => {
  if (schema.const !== undefined && value !== schema.const) {
    return `must be ${JSON.stringify(schema.const)}`;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    return 'is not one of the allowed values';
  }

  if (typeof value === 'string') {
    // JSON Schema counts code points, not UTF-16 units.
    const length = [...value].length;

    if (schema.minLength !== undefined && length < schema.minLength) {
      return 'is too short';
    }

    if (schema.maxLength !== undefined && length > schema.maxLength) {
      return 'is too long';
    }

    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) {
      return `does not match ${schema.pattern}`;
    }
  }

  if (typeof value === 'number') {
    if (
      (schema.minimum !== undefined && value < schema.minimum)
      || (schema.maximum !== undefined && value > schema.maximum)
      || (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum)
    ) {
      return 'is out of range';
    }
  }

  return undefined;
};

/** The first problem of a value against the keywords the editor schema uses, or undefined. Test-only. */
const problemOf = (schema: Schema, value: unknown, path: string): string | undefined => {
  if (schema.type && !typeMatches(schema.type, value)) {
    return `${path}: expected ${schema.type}, got ${typeOf(value)}`;
  }

  const scalar = scalarProblem(schema, value);

  if (scalar) {
    return `${path}: ${scalar}`;
  }

  if (schema.not && problemOf(schema.not, value, path) === undefined) {
    return `${path}: matches a forbidden shape`;
  }

  for (const variants of [schema.oneOf, schema.anyOf]) {
    if (variants && !variants.some((variant) => problemOf(variant, value, path) === undefined)) {
      return `${path}: matches none of the variants`;
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return `${path}: has too few items`;
    }

    for (const [index, item] of value.entries()) {
      const problem = schema.items ? problemOf(schema.items, item, `${path}[${index}]`) : undefined;

      if (problem) {
        return problem;
      }
    }
  }

  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? objectProblem(schema, value as Record<string, unknown>, path)
    : undefined;
};

const objectProblem = (schema: Schema, value: Record<string, unknown>, path: string): string | undefined => {
  const missing = (schema.required ?? []).find((key) => !(key in value));

  if (missing) {
    return `${path}.${missing}: is required`;
  }

  for (const [key, item] of Object.entries(value)) {
    const known = schema.properties?.[key];
    const keyProblem = schema.propertyNames ? problemOf(schema.propertyNames, key, `${path}.${key}`) : undefined;
    const extra = known === undefined && schema.additionalProperties === false;
    const problem = known ? problemOf(known, item, `${path}.${key}`) : undefined;

    if (keyProblem ?? problem) {
      return keyProblem ?? problem;
    }

    if (extra) {
      return `${path}.${key}: is not allowed`;
    }

    if (known === undefined && typeof schema.additionalProperties === 'object') {
      const extraProblem = problemOf(schema.additionalProperties, item, `${path}.${key}`);

      if (extraProblem) {
        return extraProblem;
      }
    }
  }

  return undefined;
};

const validDirectory = resolve(import.meta.dirname, '..', '..', '..', 'sdk', 'fixtures', 'manifests', 'valid');
const validFixtures = readdirSync(validDirectory)
  .filter((file) => file.endsWith('.json'))
  .sort();

describe('the editor schema document', () => {
  const schema = createManifestSchemaDocument() as Schema;

  it.each(validFixtures)('accepts the valid fixture %s', (file) => {
    const manifest = JSON.parse(readFileSync(resolve(validDirectory, file), 'utf8')) as unknown;

    expect(problemOf(schema, manifest, '$')).toBeUndefined();
  });

  it('refuses a manifest without a field it has no default for, so the check above is not empty', () => {
    const manifest = JSON.parse(readFileSync(resolve(validDirectory, validFixtures[0] ?? ''), 'utf8')) as Record<string,
      unknown>;

    delete manifest.label;

    expect(problemOf(schema, manifest, '$')).toBeDefined();
  });

  it('asks only for the fields an author must write', () => {
    const backend = JSON.parse(
      readFileSync(resolve(validDirectory, 'backend-exec-remove-command-only.json'), 'utf8'),
    ) as Record<string, unknown>;

    expect(backend.backend).not.toHaveProperty('routes');
    expect(problemOf(schema, backend, '$')).toBeUndefined();
  });
});
