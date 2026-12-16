import type {LeaveGuard} from './context.js';
import {resolveMaybeAsync} from './maybe-async.js';

/**
 * How asking the guards ended. `dropped` means the check was aborted: the caller treats it as "not leaving" and
 * does not act on it.
 */
export type LeaveAnswer = 'leave' | 'stay' | 'dropped' | {readonly error: unknown};

/** Registration rule shared by the host and the test fixture: a guard must answer at least one question. */
export function assertLeaveGuard(guard: LeaveGuard): void {
  if (typeof guard?.canLeave !== 'function' && typeof guard?.canUnload !== 'function') {
    throw new TypeError('navigation.guard() needs a canLeave function, a canUnload function, or both.');
  }
}

/**
 * Asks the guards one by one, in order, and stops at the first answer that is not `true`; a guard without
 * `canLeave` counts as `true`. Only the value `true` leaves. The guards are read once, so a registration made while
 * asking does not join this check.
 */
export async function askCanLeave(guards: readonly LeaveGuard[], signal: AbortSignal): Promise<LeaveAnswer> {
  for (const guard of [...guards]) {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the guard as `this`.
    const canLeave = guard.canLeave;

    if (canLeave === undefined) {
      continue;
    }

    // No fallback for an undefined answer: a forgotten `return` must stay, only `true` leaves.
    const outcome = await resolveMaybeAsync(() => canLeave.call(guard, {signal}), signal);

    if (outcome.kind === 'dropped') {
      return 'dropped';
    }

    if (outcome.kind === 'error') {
      return {error: outcome.error};
    }

    if (outcome.kind === 'empty' || outcome.value !== true) {
      return 'stay';
    }
  }

  // A guard may have answered `true` in the same tick that the check was dropped.
  return signal.aborted ? 'dropped' : 'leave';
}

/**
 * `true` when the tab may close without the browser's prompt. Only `false` prompts; a guard without `canUnload`
 * counts as `true`, and so does one that throws (the error goes to `log`).
 */
export function askCanUnload(guards: readonly LeaveGuard[], log: (error: unknown) => void): boolean {
  for (const guard of guards) {
    try {
      if (guard.canUnload?.() === false) {
        return false;
      }
    } catch (error) {
      log(error);
    }
  }

  return true;
}
