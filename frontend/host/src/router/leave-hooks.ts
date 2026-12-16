import {type Hooks, type HooksContext, type NavigateOptions, serializeSearch} from 'sv-router';
import {resolvePageRoute} from './create-app-router.js';
import type {PluginPageTable} from './host-routes.js';
import type {CapturedLink, LeaveTarget} from '../services/leave-guard/leave-guard.service.js';

const LEAVE_HELD = new Error('Navigation is held for a leave check');

export interface CreateLeaveHooksDeps {
  request(target: LeaveTarget, proceed: () => void): 'pass' | 'held';
  getPageTable(): PluginPageTable;
  takeRawLink(pathname: string): CapturedLink | undefined;
  takeTraversal(): boolean;
  navigate(pathname: string, options: NavigateOptions): unknown;
  logError(error: unknown): void;
}

export function createLeaveHooks(deps: CreateLeaveHooksDeps): Hooks {
  return {
    beforeLoad(context: HooksContext): void {
      if (deps.takeTraversal()) {
        return;
      }

      const navigation = context as HooksContext & {
        scrollToTop?: ScrollBehavior | false;
        viewTransition?: boolean;
      };
      const {pathname} = navigation;
      const rawLink = deps.takeRawLink(pathname);
      const rawSearch = rawLink?.search ?? navigation.search;
      const normalizedSearch = serializeSearch(navigation.search) ?? '';
      const hash = rawLink?.hash ?? navigation.hash ?? '';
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
        {key, plugin: resolvePageRoute(pathname, deps.getPageTable())?.name ?? null},
        () => {
          void deps.navigate(pathname, options);
        },
      );

      if (result === 'held') {
        throw LEAVE_HELD;
      }
    },
    onError(error: unknown): void {
      if (error === LEAVE_HELD) {
        return;
      }

      deps.logError(error);
    },
  };
}
