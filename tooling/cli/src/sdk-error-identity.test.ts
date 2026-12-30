import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {transform} from 'esbuild';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import * as hostSdk from '@mndw/sdk';
import type {BackendBlocker} from '@mndw/sdk';
import {packPlugin} from './pack.js';

type ErrorClass = (new(...args: never[]) => Error) & {prototype: Error};

const ERROR_CLASS_NAMES = [
  'BackendBadGateway',
  'BackendBlocked',
  'BackendDisabled',
  'BackendError',
  'BackendIncompatible',
  'BackendMaintenance',
  'BackendNotApproved',
  'BackendStarting',
  'BackendStatusQueryError',
  'BackendTransportMismatch',
  'BackendUnavailable',
  'BackendUnknownId',
  'ClientActionError',
  'ClientWriteError',
  'ClientsReadError',
  'HistoryError',
  'InterfaceWriteError',
  'MwsReadError',
  'PageRouteError',
  'PluginStorageError',
  'PolicyWriteError',
  'TelemetryError',
];

const hostNamespace = hostSdk as unknown as Record<string, unknown>;

const errorClassNames = (namespace: Record<string, unknown>): string[] => {
  return Object.entries(namespace)
    .filter(([, value]) => typeof value === 'function' && value.prototype instanceof Error)
    .map(([name]) => name)
    .sort();
};

const getErrorClass = (namespace: Record<string, unknown>, name: string): ErrorClass => {
  const value = namespace[name];

  if (typeof value !== 'function' || !(value.prototype instanceof Error)) {
    throw new Error(`packed SDK does not export error class ${name}`);
  }

  return value as ErrorClass;
};

const loadPacked = async (js: string): Promise<Record<string, unknown>> => {
  const {code} = await transform(js, {format: 'cjs', loader: 'js'});
  const module = {exports: {} as Record<string, unknown>};
  const requireStub = (id: string): unknown => {
    if (id === '@rci-tools/core') {
      return {RciResponseHelper: class {}};
    }

    throw new Error(`packed probe requires an unexpected module: ${id}`);
  };

  // Execute this locally packed test bundle in the current realm.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call
  new Function('module', 'exports', 'require', code)(module, module.exports, requireStub);

  return module.exports;
};

const packProbe = async (dir: string): Promise<Record<string, unknown>> => {
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      manifestVersion: 1,
      name: 'sdk-error-identity-widget',
      version: '0.1.0',
      type: 'widget',
      label: 'SDK error identity',
      entry: 'index.js',
      size: {w: 3, h: 2},
    }),
  );
  mkdirSync(join(dir, 'src'), {recursive: true});
  writeFileSync(
    join(dir, 'src', 'index.ts'),
    [
      'import * as sdk from \'@mndw/sdk\';',
      'import {BackendBlocked} from \'@mndw/sdk\';',
      'export const packedSdk = sdk;',
      'export const blockersOf = (pending: Promise<unknown>): Promise<unknown> =>',
      '  pending.then(() => [], (error: unknown) => (error instanceof BackendBlocked ? error.blockers : []));',
      'export const createInstance = () => ({unmount() {}});',
      '',
    ].join('\n'),
  );

  await packPlugin(dir);

  return loadPacked(readFileSync(join(dir, 'dist', 'index.js'), 'utf8'));
};

describe('SDK error identity in a packed plugin', () => {
  let dir: string;
  let packedModule: Record<string, unknown>;
  let packedSdk: Record<string, unknown>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-sdk-error-identity-'));
    packedModule = await packProbe(dir);

    const sdk = packedModule.packedSdk;

    if (typeof sdk !== 'object' || sdk === null) {
      throw new Error('packed probe does not export its SDK namespace');
    }

    packedSdk = sdk as Record<string, unknown>;
  });

  afterAll(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('bundles its own copy of every error class', () => {
    expect(errorClassNames(packedSdk)).toEqual(ERROR_CLASS_NAMES);
    expect(errorClassNames(hostNamespace)).toEqual(ERROR_CLASS_NAMES);

    for (const name of ERROR_CLASS_NAMES) {
      expect(getErrorClass(packedSdk, name)).not.toBe(getErrorClass(hostNamespace, name));
    }
  });

  it.each(ERROR_CLASS_NAMES)('matches a host-created %s with instanceof', (name) => {
    const value = Object.create(getErrorClass(hostNamespace, name).prototype) as object;

    for (const other of ERROR_CLASS_NAMES) {
      const matches = other === name || (other === 'BackendError' && name.startsWith('Backend'));

      expect(value instanceof getErrorClass(packedSdk, other)).toBe(matches);
    }
  });

  it('reads the blockers of a host-created BackendBlocked from a rejection', async () => {
    const blockers: BackendBlocker[] = [
      {
        capability: 'persistent-rci-session:write',
        reason: 'prerequisite-unavailable',
        prerequisite: 'controller-token',
      },
    ];
    const blockersOf = packedModule.blockersOf as (pending: Promise<unknown>) => Promise<unknown>;
    const error = new hostSdk.BackendBlocked('mwsd', blockers, null);

    await expect(blockersOf(Promise.reject(error))).resolves.toBe(blockers);
  });
});
