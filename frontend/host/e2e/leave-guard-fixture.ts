import {mount, unmount} from 'svelte';
import {type NavigateOptions, Router, createRouter} from 'sv-router';
import A from './pages/leave-guard-a.svelte';
import B from './pages/leave-guard-b.svelte';
import C from './pages/leave-guard-c.svelte';
import {createLeaveHooks} from '../src/router/leave-hooks.js';
import type {PluginPageTable} from '../src/router/host-routes.js';
import {createLeaveGuardService} from '../src/services/leave-guard/leave-guard.service.js';

declare global {
  interface Window {
    leaveGuardCheckCount: number;
  }
}

type FixturePath = '/a' | '/b' | '/c';

const pages = new Map([
  ['a', '/a'],
  ['b', '/b'],
  ['c', '/c'],
]);
const pageTable: PluginPageTable = {
  baseRouteOf: (plugin) => pages.get(plugin),
  pluginNameOf: (route) => [...pages].find(([, baseRoute]) => baseRoute === route)?.[0],
};
const leaveGuards = createLeaveGuardService({
  hasRoute: (owner) => pages.has(owner),
  confirmOnError: () => Promise.resolve(true),
  logError: (error) => console.error(error),
});

window.leaveGuardCheckCount = 0;

let replayNavigate: (pathname: string, options: NavigateOptions) => unknown = () => undefined;
const leaveHooks = createLeaveHooks({
  request: (target, proceed) => leaveGuards.request(target, proceed),
  getPageTable: () => pageTable,
  takeRawLink: (target) => leaveGuards.takeRawLink(target),
  takeTraversal: () => leaveGuards.takeTraversal(),
  navigate: (pathname, options) => replayNavigate(pathname, options),
  logError: (error) => console.error(error),
});
const router = createRouter({
  '/': {
    '/a': A,
    '/b': B,
    '/c': C,
  },
  'hooks': leaveHooks,
});

replayNavigate = (pathname, options) => router.navigate(pathname as FixturePath, options);

const target = document.getElementById('app');

if (target === null) {
  throw new Error('Leave guard fixture root is missing');
}

const mountTarget = target;

leaveGuards.install(window);

let routerMount = mount(Router, {target: mountTarget});

export async function remountRouter(): Promise<void> {
  await unmount(routerMount);

  routerMount = mount(Router, {target: mountTarget});
}

export {leaveGuards};
