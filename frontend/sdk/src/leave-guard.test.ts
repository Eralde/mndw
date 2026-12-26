import {EMPTY, Observable, of, throwError} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import type {LeaveGuard} from './context.js';
import {askCanLeave, askCanUnload, assertLeaveGuard} from './leave-guard.js';

const failure = new Error('failed');

interface AskRow {
  readonly name: string;
  readonly guards: (calls: string[]) => LeaveGuard[];
  readonly expected: unknown;
  readonly calls?: string[];
}

const named = (calls: string[], name: string, answer: LeaveGuard['canLeave']): LeaveGuard => ({
  canLeave: (check) => {
    calls.push(name);

    return answer?.(check) as never;
  },
});

const ASK_ROWS: readonly AskRow[] = [
  {
    name: 'no guards leave',
    guards: () => [],
    expected: 'leave',
  },
  {
    name: 'asks in registration order and leaves when every guard answers true',
    guards: (calls) => [
      named(calls, 'first', () => true),
      named(calls, 'second', () => Promise.resolve(true)),
      named(calls, 'third', () => of(true)),
    ],
    expected: 'leave',
    calls: ['first', 'second', 'third'],
  },
  {
    name: 'stops at the first answer that is not true',
    guards: (
      calls,
    ) => [named(calls, 'first', () => true), named(calls, 'second', () => false), named(calls, 'third', () => true)],
    expected: 'stay',
    calls: ['first', 'second'],
  },
  {
    name: 'a guard without canLeave passes',
    guards: (calls) => [{canUnload: () => false}, named(calls, 'second', () => true)],
    expected: 'leave',
    calls: ['second'],
  },
  {
    name: 'an Observable that completes without a value stays',
    guards: () => [{canLeave: () => EMPTY}],
    expected: 'stay',
  },
  {
    name: 'a canLeave that returns undefined stays',
    guards: () => [{canLeave: () => undefined as never}],
    expected: 'stay',
  },
  {
    name: 'only the value true leaves',
    guards: () => [{canLeave: () => 'yes' as never}],
    expected: 'stay',
  },
  {
    name: 'a thrown error is reported',
    guards: () => [{
      canLeave: () => {
        throw failure;
      },
    }],
    expected: {error: failure},
  },
  {
    name: 'a rejected Promise is reported',
    guards: () => [{canLeave: () => Promise.reject(failure)}],
    expected: {error: failure},
  },
  {
    name: 'an emitted error is reported',
    guards: () => [{canLeave: () => throwError(() => failure)}],
    expected: {error: failure},
  },
];

describe('askCanLeave', () => {
  it.each(ASK_ROWS)('$name', async ({guards, expected, calls: expectedCalls}) => {
    const calls: string[] = [];

    await expect(askCanLeave(guards(calls), new AbortController().signal)).resolves.toEqual(expected);

    if (expectedCalls !== undefined) {
      expect(calls).toEqual(expectedCalls);
    }
  });

  it('is dropped when the signal aborts while a guard is answering, and ignores the late answer', async () => {
    const controller = new AbortController();
    const later = vi.fn(() => true);
    let tornDown = false;
    const pending = askCanLeave(
      [
        {canLeave: () => new Observable<boolean>(() => () => (tornDown = true))},
        {canLeave: later},
      ],
      controller.signal,
    );

    controller.abort();

    await expect(pending).resolves.toBe('dropped');
    expect(tornDown).toBe(true);
    expect(later).not.toHaveBeenCalled();
  });

  it('gives every guard the signal of the check', async () => {
    const controller = new AbortController();
    const seen: AbortSignal[] = [];

    await askCanLeave([{canLeave: (check) => (seen.push(check.signal), true)}], controller.signal);

    expect(seen).toEqual([controller.signal]);
  });
});

describe('askCanUnload', () => {
  it('lets the tab close without a prompt when no guard has canUnload', () => {
    expect(askCanUnload([{canLeave: () => false}, {}], vi.fn())).toBe(true);
  });

  it('prompts when any guard answers false', () => {
    expect(askCanUnload([{canUnload: () => true}, {canUnload: () => false}], vi.fn())).toBe(false);
  });

  it('counts a throw as true and logs it', () => {
    const log = vi.fn();

    expect(askCanUnload(
      [{
        canUnload: () => {
          throw failure;
        },
      }, {
        canUnload: () => true,
      }],
      log,
    )).toBe(true);
    expect(log).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('prompts only for the value false', () => {
    expect(askCanUnload([{canUnload: () => undefined as never}, {canUnload: () => 0 as never}], vi.fn())).toBe(true);
  });
});

describe('assertLeaveGuard', () => {
  it('rejects a guard with neither function', () => {
    expect(() => assertLeaveGuard({})).toThrow(TypeError);
    expect(() => assertLeaveGuard({canLeave: 'yes'} as never)).toThrow(TypeError);
    expect(() => assertLeaveGuard(null as never)).toThrow(TypeError);
  });

  it('accepts either function alone', () => {
    expect(() => assertLeaveGuard({canLeave: () => true})).not.toThrow();
    expect(() => assertLeaveGuard({canUnload: () => true})).not.toThrow();
  });
});
