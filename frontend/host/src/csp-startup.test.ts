// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';

import {cspViolationLog} from './services/csp-violations.js';

describe('csp-startup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('never calls Function while an object schema is created and parsed', async () => {
    await import('./csp-startup.js');

    const calls: unknown[][] = [];
    const NativeFunction = globalThis.Function;

    vi.stubGlobal(
      'Function',
      new Proxy(
        NativeFunction,
        {
          construct(target, args): object {
            calls.push(args);

            return Reflect.construct(target, args) as object;
          },
        },
      ),
    );

    const schema = z.object({name: z.string(), nested: z.object({count: z.number()})});

    expect(schema.parse({name: 'a', nested: {count: 1}})).toEqual({name: 'a', nested: {count: 1}});
    expect(schema.safeParse({name: 1}).success).toBe(false);
    expect(calls).toEqual([]);
  });

  it('feeds page violation events into the log', async () => {
    await import('./csp-startup.js');

    const event = Object.assign(
      new Event('securitypolicyviolation'),
      {
        blockedURI: 'eval',
        effectiveDirective: 'script-src',
        disposition: 'enforce',
        sourceFile: '',
        lineNumber: 0,
      },
    );

    window.dispatchEvent(event);

    expect(cspViolationLog.snapshot().violations).toEqual([
      expect.objectContaining({blocked: 'eval', directive: 'script-src', count: 1}),
    ]);
  });
});
