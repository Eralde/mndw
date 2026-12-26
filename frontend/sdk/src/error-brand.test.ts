import {describe, expect, it} from 'vitest';
import {
  BackendBlocked as SdkBackendBlocked,
  BackendDisabled,
  BackendError,
  BackendNotApproved,
} from './backend-errors.js';
import {PageRouteError} from './context.js';
import {ERROR_BRAND} from './error-brand.js';
import {InterfaceWriteError} from './interface-source.js';
import {TelemetryError} from './telemetry-client.js';

describe('SDK error brand inheritance', () => {
  it('preserves same-copy error inheritance and narrows subclass types', () => {
    const error: unknown = new SdkBackendBlocked('mwsd', [], null);

    expect(error instanceof SdkBackendBlocked).toBe(true);
    expect(error instanceof BackendError).toBe(true);
    expect(error instanceof Error).toBe(true);
    expect(error instanceof BackendDisabled).toBe(false);

    if (error instanceof SdkBackendBlocked) {
      expect(error.blockers).toEqual([]);
      expect(error.retryAfterSeconds).toBeNull();
    }
  });

  it('matches the same backend error brands from another SDK copy', () => {
    class ForeignBackendError extends Error {
      public static readonly [ERROR_BRAND]: string = 'BackendError';
    }

    class ForeignBackendNotApproved extends ForeignBackendError {
      public static override readonly [ERROR_BRAND]: string = 'BackendNotApproved';
    }

    const foreignError = new ForeignBackendNotApproved();

    expect(foreignError instanceof BackendNotApproved).toBe(true);
    expect(foreignError instanceof BackendError).toBe(true);
    expect(foreignError instanceof BackendDisabled).toBe(false);
    expect(foreignError instanceof TelemetryError).toBe(false);
    expect(foreignError instanceof PageRouteError).toBe(false);
  });

  it('matches an interface write error from another SDK copy and keeps its fields', () => {
    class ForeignInterfaceWriteError extends Error {
      public static readonly [ERROR_BRAND]: string = 'InterfaceWriteError';
    }

    const failure = {query: {path: 'system.configuration.save'}, errors: {}};
    const error = new InterfaceWriteError([failure], null);

    expect(new ForeignInterfaceWriteError() instanceof InterfaceWriteError).toBe(true);
    expect(new ForeignInterfaceWriteError() instanceof PageRouteError).toBe(false);
    expect(error instanceof InterfaceWriteError).toBe(true);
    expect(error.message).toBe('Interface write failed: system.configuration.save');
    expect(error.errors).toEqual([failure]);
    expect(error.replies).toBeNull();
  });

  it('keeps unbranded subclasses on ordinary instanceof semantics', () => {
    class CustomBackendError extends BackendError {}

    class ForeignBackendError extends Error {
      public static readonly [ERROR_BRAND]: string = 'BackendError';
    }

    const customError = new CustomBackendError('custom', 'INTERNAL');

    expect(customError instanceof CustomBackendError).toBe(true);
    expect(customError instanceof BackendError).toBe(true);
    expect(new BackendError('base', 'INTERNAL') instanceof CustomBackendError).toBe(false);
    expect(new ForeignBackendError() instanceof CustomBackendError).toBe(false);
  });
});

describe('SDK error brand rejection', () => {
  it('does not accept legacy, forged, getter-backed, or unrelated values', () => {
    const OldBackendBlocked = class BackendBlocked extends Error {
      public readonly code = 'BACKEND_BLOCKED';
    };

    const getterPrototype = Object.create(null) as object;

    Object.defineProperty(
      getterPrototype,
      'constructor',
      {
        get: () => {
          throw new Error('constructor getter must not run');
        },
      },
    );

    const values: unknown[] = [
      new OldBackendBlocked(),
      {code: 'BACKEND_BLOCKED', blockers: []},
      Object.create(null) as object,
      Object.create(getterPrototype) as object,
      () => undefined,
      null,
      undefined,
      'BACKEND_BLOCKED',
      1,
    ];

    for (const value of values) {
      expect(SdkBackendBlocked[Symbol.hasInstance](value)).toBe(false);
      expect(BackendError[Symbol.hasInstance](value)).toBe(false);
    }
  });
});
