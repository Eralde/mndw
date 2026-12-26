import type {LeaveGuard} from '@mndw/sdk';
import {askCanLeave, askCanUnload} from '@mndw/sdk-internal';
import {serializeSearch} from 'sv-router';
import {installUnloadPrompt} from './unload.js';

export interface LeaveTarget {
  readonly key: string;
  readonly plugin: string | null;
  readonly historyTraversal?: boolean;
}

export interface CapturedLink {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface CapturedLinkTarget {
  readonly pathname: string;
  readonly normalizedSearch: string;
  readonly hash: string;
}

export interface LeaveGuardServiceDeps {
  hasRoute(owner: string): boolean;
  confirmOnError(signal: AbortSignal): Promise<boolean>;
  logError(error: unknown): void;
}

export interface LeaveGuardService {
  register(owner: string, scope: symbol, guard: LeaveGuard): () => void;
  disposeScope(scope: symbol): void;
  request(target: LeaveTarget, proceed: () => void): 'pass' | 'held';
  requestLogout(): Promise<boolean>;
  mayUnload(): boolean;
  install(target: Window & typeof globalThis): () => void;
  takeRawLink(target: CapturedLinkTarget): CapturedLink | undefined;
  takeTraversal(): boolean;
}

interface Registration {
  readonly owner: string;
  readonly scope: symbol;
  readonly guard: LeaveGuard;
}

interface PendingCheck {
  readonly key: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly guards: readonly Registration[];
  readonly replay: boolean;
  readonly proceed: (() => void) | undefined;
  readonly result: Promise<boolean>;
  resolveResult(value: boolean): void;
  settled: boolean;
}

interface ReplayPass {
  readonly key: string;
  readonly owners: readonly string[];
}

interface StartResult {
  readonly status: 'pass' | 'held';
  readonly result: Promise<boolean>;
}

function sameRegistrations(left: readonly Registration[], right: readonly Registration[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

// Match sv-router's private search parser when comparing a captured link with the route context.
function parseSearchValue(value: string): string | number | boolean {
  if (value === '') {
    return '';
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  const number = Number(value);

  return Number.isNaN(number) ? value : number;
}

function normalizeCapturedSearch(search: string): string {
  const values = Object.fromEntries(
    Array.from(new URLSearchParams(search), ([key, value]) => [key, parseSearchValue(value)]),
  );

  return serializeSearch(values) ?? '';
}

type BrowserWindow = Window & typeof globalThis;

function isHeldRouteLink(
  event: MouseEvent,
  target: BrowserWindow,
): CapturedLink | undefined {
  const clicked = event.target;

  if (!(clicked instanceof target.Element)) {
    return undefined;
  }

  const anchor = clicked.closest('a[href]');

  if (
    anchor === null
    || anchor.hasAttribute('target')
    || anchor.hasAttribute('download')
    || anchor.getAttribute('href')?.startsWith('#') === true
  ) {
    return undefined;
  }

  try {
    const href = anchor.getAttribute('href');

    if (href === null) {
      return undefined;
    }

    const url = new URL(href, target.location.href);

    if (url.origin !== target.location.origin) {
      return undefined;
    }

    return {pathname: url.pathname, search: url.search, hash: url.hash};
  } catch (_error) {
    return undefined;
  }
}

export function createLeaveGuardService(deps: LeaveGuardServiceDeps): LeaveGuardService {
  const registrations: Registration[] = [];
  let replayPass: ReplayPass | undefined;
  let generation = 0;
  let pending: PendingCheck | undefined;
  let installedWindow: BrowserWindow | undefined;
  let capturedLink: CapturedLink | undefined;
  let clickClearTimer: number | undefined;
  let traversing = false;
  let traversalClearTimer: number | undefined;
  let removeUnloadPrompt: (() => void) | undefined;

  const resolveRegistrations = (plugin: string | null): Registration[] =>
    registrations.filter((entry) => {
      if (entry.owner === plugin) {
        return false;
      }

      try {
        return deps.hasRoute(entry.owner);
      } catch (_error) {
        return false;
      }
    });

  const settle = (check: PendingCheck, value: boolean): void => {
    if (check.settled) {
      return;
    }

    check.settled = true;

    if (pending === check) {
      pending = undefined;
    }

    check.resolveResult(value);
  };

  const abortPending = (): void => {
    if (pending === undefined) {
      return;
    }

    const previous = pending;

    pending = undefined;
    generation += 1;

    previous.controller.abort();
    settle(previous, false);
  };

  const isCurrent = (check: PendingCheck): boolean =>
    pending === check && generation === check.generation && !check.controller.signal.aborted;

  const evaluate = async (check: PendingCheck): Promise<void> => {
    const answer = await askCanLeave(
      check.guards.map((entry) => entry.guard),
      check.controller.signal,
    );

    if (!isCurrent(check)) {
      return;
    }

    let mayLeave = answer === 'leave';

    if (typeof answer === 'object' && answer !== null && 'error' in answer) {
      deps.logError(answer.error);

      try {
        mayLeave = await deps.confirmOnError(check.controller.signal);
      } catch (error) {
        deps.logError(error);
      }
    }

    if (!isCurrent(check)) {
      return;
    }

    if (mayLeave && check.replay) {
      replayPass = {key: check.key, owners: check.guards.map((entry) => entry.owner)};
    }

    settle(check, mayLeave);

    if (mayLeave) {
      check.proceed?.();
    }
  };

  const start = (
    target: LeaveTarget,
    proceed: (() => void) | undefined,
    replay: boolean,
  ): StartResult => {
    const guards = resolveRegistrations(target.plugin);

    if (guards.length === 0) {
      if (pending !== undefined && !pending.guards.some((entry) => entry.owner === target.plugin)) {
        abortPending();
      }

      return {status: 'pass', result: Promise.resolve(true)};
    }

    if (pending !== undefined && pending.key !== target.key) {
      abortPending();
    }

    if (pending?.key === target.key) {
      if (sameRegistrations(pending.guards, guards)) {
        return {status: 'held', result: pending.result};
      }

      abortPending();
    }

    let resolveResult: (value: boolean) => void = () => {};
    const result = new Promise<boolean>((resolve) => {
      resolveResult = resolve;
    });
    const check: PendingCheck = {
      key: target.key,
      generation: ++generation,
      controller: new AbortController(),
      guards,
      replay,
      proceed,
      result,
      resolveResult,
      settled: false,
    };

    pending = check;
    void evaluate(check);

    return {status: 'held', result};
  };

  const recordClick = (event: MouseEvent): void => {
    const link = installedWindow === undefined ? undefined : isHeldRouteLink(event, installedWindow);

    if (installedWindow !== undefined && clickClearTimer !== undefined) {
      installedWindow.clearTimeout(clickClearTimer);

      clickClearTimer = undefined;
    }

    if (link === undefined) {
      capturedLink = undefined;

      return;
    }

    capturedLink = link;
    clickClearTimer = installedWindow?.setTimeout(
      () => {
        if (capturedLink === link) {
          capturedLink = undefined;
        }

        clickClearTimer = undefined;
      },
      0,
    );
  };

  const recordTraversal = (): void => {
    if (installedWindow === undefined) {
      return;
    }

    if (traversalClearTimer !== undefined) {
      installedWindow.clearTimeout(traversalClearTimer);
    }

    traversing = true;
    traversalClearTimer = installedWindow.setTimeout(
      () => {
        traversing = false;
        traversalClearTimer = undefined;
      },
      0,
    );
  };

  const mayUnload = (): boolean => {
    const guards = registrations.filter((entry) => {
      try {
        return deps.hasRoute(entry.owner);
      } catch (_error) {
        return false;
      }
    });

    return askCanUnload(guards.map((entry) => entry.guard), (error) => deps.logError(error));
  };

  return {
    register(owner, scope, guard) {
      const registration = {owner, scope, guard};

      registrations.push(registration);

      let registered = true;

      return () => {
        if (!registered) {
          return;
        }

        registered = false;

        const index = registrations.indexOf(registration);

        if (index !== -1) {
          registrations.splice(index, 1);
        }
      };
    },
    disposeScope(scope) {
      for (let index = registrations.length - 1; index >= 0; index -= 1) {
        if (registrations[index]?.scope === scope) {
          registrations.splice(index, 1);
        }
      }

      if (pending?.guards.some((entry) => entry.scope === scope) === true) {
        abortPending();
      }
    },
    request(target, proceed) {
      if (target.historyTraversal && replayPass !== undefined && replayPass.key !== target.key) {
        replayPass = undefined;
      }

      if (replayPass?.key === target.key) {
        replayPass = undefined;

        return 'pass';
      }

      const preservesReplayPass = replayPass?.owners.includes(target.plugin ?? '') === true;
      const result = start(target, proceed, true).status;

      if (result === 'held' || !preservesReplayPass) {
        replayPass = undefined;
      }

      return result;
    },
    requestLogout() {
      return start({key: 'logout', plugin: null}, undefined, false).result;
    },
    mayUnload,
    install(target) {
      if (installedWindow !== undefined) {
        installedWindow.removeEventListener('click', recordClick, true);
        installedWindow.removeEventListener('popstate', recordTraversal, true);
        removeUnloadPrompt?.();

        if (clickClearTimer !== undefined) {
          installedWindow.clearTimeout(clickClearTimer);
        }

        if (traversalClearTimer !== undefined) {
          installedWindow.clearTimeout(traversalClearTimer);
        }
      }

      capturedLink = undefined;
      clickClearTimer = undefined;
      traversing = false;
      traversalClearTimer = undefined;
      installedWindow = target;

      target.addEventListener('click', recordClick, true);
      target.addEventListener('popstate', recordTraversal, true);

      removeUnloadPrompt = installUnloadPrompt(target, mayUnload);

      return () => {
        if (installedWindow !== target) {
          return;
        }

        target.removeEventListener('click', recordClick, true);
        target.removeEventListener('popstate', recordTraversal, true);
        removeUnloadPrompt?.();

        if (clickClearTimer !== undefined) {
          target.clearTimeout(clickClearTimer);
        }

        if (traversalClearTimer !== undefined) {
          target.clearTimeout(traversalClearTimer);
        }

        installedWindow = undefined;
        capturedLink = undefined;
        clickClearTimer = undefined;
        traversing = false;
        traversalClearTimer = undefined;
        removeUnloadPrompt = undefined;
      };
    },
    takeRawLink(target) {
      const link = capturedLink;

      if (link?.pathname !== target.pathname) {
        return undefined;
      }

      if (normalizeCapturedSearch(link.search) !== target.normalizedSearch || link.hash !== target.hash) {
        return undefined;
      }

      capturedLink = undefined;

      if (installedWindow !== undefined && clickClearTimer !== undefined) {
        installedWindow.clearTimeout(clickClearTimer);

        clickClearTimer = undefined;
      }

      return link;
    },
    takeTraversal() {
      const result = traversing;

      traversing = false;

      if (installedWindow !== undefined && traversalClearTimer !== undefined) {
        installedWindow.clearTimeout(traversalClearTimer);

        traversalClearTimer = undefined;
      }

      return result;
    },
  };
}
