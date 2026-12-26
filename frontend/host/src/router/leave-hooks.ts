import {type Hooks, type HooksContext, type NavigateOptions, serializeSearch} from 'sv-router';
import type {PluginPageTable} from './host-routes.js';
import type {CapturedLinkTarget, LeaveTarget} from '../services/leave-guard/leave-guard.service.js';
import {HistoryPosition, type HistoryPositionStamp} from './history-position.js';

const LEAVE_HELD = new Error('Navigation is held for a leave check');

interface PendingTraversalRestore {
  readonly destination: HistoryPositionStamp;
  readonly source: HistoryPositionStamp;
  replay: boolean;
}

interface TraversalState {
  restore?: PendingTraversalRestore;
}

function resolveTargetPlugin(pathname: string, pageTable: PluginPageTable): string | null {
  const withoutTrailingSlash = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const segmentEnd = withoutTrailingSlash.indexOf('/', 1);
  const baseRoute = segmentEnd === -1 ? withoutTrailingSlash : withoutTrailingSlash.slice(0, segmentEnd);

  return pageTable.pluginNameOf(baseRoute) ?? null;
}

export interface CreateLeaveHooksDeps {
  request(target: LeaveTarget, proceed: () => void): 'pass' | 'held';
  getPageTable(): PluginPageTable;
  takeRawLink(target: CapturedLinkTarget): {readonly search: string; readonly hash: string} | undefined;
  takeTraversal(): boolean;
  navigate(pathname: string, options: NavigateOptions): unknown;
  logError(error: unknown): void;
  historyPosition?: HistoryPosition;
  getLocation?(): Pick<Location, 'pathname' | 'search' | 'hash'>;
}

function replayAfterRestore(
  destination: HistoryPositionStamp,
  historyPosition: HistoryPosition,
  traversalState: TraversalState,
): void {
  const restore = traversalState.restore;

  if (
    restore?.source.segment !== destination.segment
    || restore?.source.position !== destination.position
  ) {
    return;
  }

  traversalState.restore = undefined;

  if (restore.replay) {
    const replayDelta = historyPosition.deltaTo(restore.destination);

    if (replayDelta !== undefined && replayDelta !== 0) {
      historyPosition.go(replayDelta);
    }
  }
}

function handleTraversal(
  context: HooksContext,
  deps: CreateLeaveHooksDeps,
  historyPosition: HistoryPosition,
  traversalContexts: WeakSet<HooksContext>,
  traversalState: TraversalState,
): boolean {
  if (!deps.takeTraversal()) {
    return false;
  }

  traversalContexts.add(context);

  const traversal = historyPosition.traversal();

  if (traversal === undefined || traversal.delta === 0) {
    if (traversal !== undefined) {
      replayAfterRestore(traversal.destination, historyPosition, traversalState);
    }

    return true;
  }

  const location = deps.getLocation?.() ?? globalThis.location;
  const pathname = location.pathname;
  const destination = traversal.destination;
  const source = {segment: destination.segment, position: destination.position - traversal.delta};
  const result = deps.request(
    {
      key: `history:${destination.segment}:${destination.position}`,
      plugin: resolveTargetPlugin(pathname, deps.getPageTable()),
      historyTraversal: true,
    },
    () => {
      const restore = traversalState.restore;

      if (
        restore?.destination.segment === destination.segment
        && restore?.destination.position === destination.position
        && restore?.source.segment === source.segment
        && restore?.source.position === source.position
      ) {
        restore.replay = true;

        return;
      }

      const replayDelta = historyPosition.deltaTo(destination);

      if (replayDelta !== undefined && replayDelta !== 0) {
        historyPosition.go(replayDelta);
      }
    },
  );

  if (result === 'held') {
    traversalState.restore = {destination, source, replay: false};

    historyPosition.go(-traversal.delta);
    throw LEAVE_HELD;
  }

  return true;
}

export function createLeaveHooks(deps: CreateLeaveHooksDeps): Hooks {
  const historyPosition = deps.historyPosition ?? new HistoryPosition(globalThis.history);
  const traversalContexts = new WeakSet<HooksContext>();
  const traversalState: TraversalState = {};

  return {
    beforeLoad(context: HooksContext): void {
      if (handleTraversal(context, deps, historyPosition, traversalContexts, traversalState)) {
        return;
      }

      historyPosition.syncCurrentEntry();

      const navigation = context as HooksContext & {
        scrollToTop?: ScrollBehavior | false;
        viewTransition?: boolean;
      };
      const {pathname} = navigation;
      const normalizedSearch = serializeSearch(navigation.search) ?? '';
      const hash = navigation.hash ?? '';
      // sv-router exposes parsed search here, so a code-provided query string can lose its spelling on replay.
      const rawLink = deps.takeRawLink({pathname, normalizedSearch, hash});
      const rawSearch = rawLink?.search ?? navigation.search;
      const key = `push:${pathname}${normalizedSearch}${navigation.hash ?? ''}`;
      const options: NavigateOptions = {
        search: rawSearch,
        hash,
        replace: navigation.replace,
        state: navigation.state,
        scrollToTop: navigation.scrollToTop,
        viewTransition: navigation.viewTransition,
      };
      const result = deps.request(
        {key, plugin: resolveTargetPlugin(pathname, deps.getPageTable())},
        () => {
          void deps.navigate(pathname, options);
        },
      );

      if (result === 'held') {
        throw LEAVE_HELD;
      }
    },
    afterLoad(context: HooksContext): void {
      historyPosition.afterLoad({replace: context.replace === true, traversal: traversalContexts.delete(context)});
    },
    onError(error: unknown): void {
      if (error === LEAVE_HELD) {
        return;
      }

      deps.logError(error);
    },
  };
}
