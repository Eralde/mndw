import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {PageRouteError} from './context.js';
import {ERROR_BRAND} from './error-brand.js';
import {PluginStorageError, pluginStorageLimits} from './storage.js';

describe('pluginStorageLimits', () => {
  it('equals the limits the daemon enforces', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../../contracts/mgmt/fixtures/plugin-storage-limits.json', import.meta.url), 'utf8'),
    ) as {maxPluginBytes: number; maxKeys: number; maxKeyBytes: number};

    expect(pluginStorageLimits).toEqual({
      pluginBytes: fixture.maxPluginBytes,
      keys: fixture.maxKeys,
      keyBytes: fixture.maxKeyBytes,
    });
  });
});

describe('PluginStorageError', () => {
  it('is matched by instanceof when it comes from another SDK copy', () => {
    class ForeignPluginStorageError extends Error {
      public static readonly [ERROR_BRAND]: string = 'PluginStorageError';
    }

    expect(new ForeignPluginStorageError() instanceof PluginStorageError).toBe(true);
    expect(new ForeignPluginStorageError() instanceof PageRouteError).toBe(false);
    expect(new PluginStorageError('QUOTA', 'full') instanceof PageRouteError).toBe(false);
  });

  it('carries its code and name', () => {
    const cause = new Error('network');
    const error = new PluginStorageError('UNAVAILABLE', 'no answer', {cause});

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PluginStorageError');
    expect(error.code).toBe('UNAVAILABLE');
    expect(error.cause).toBe(cause);
  });
});
