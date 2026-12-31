<script lang="ts">
import {scrollbar} from '@mndw/ui-svelte';
import {focusTrap} from '../components/focus-trap/focus-trap-action.js';
import {onMount, untrack} from 'svelte';
import {appState} from '../state/app.svelte.js';
import {mobileMediaQuery} from './breakpoint.js';
import {SIDEBAR_ID, SIDEBAR_TOGGLE_ID} from './ids.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {getHostServices} from '../host-services-context.js';
import {HOST_PATHS} from '../router/host-routes.js';
import {type MenuNavItem, getMenuNavItems} from './menu/menu-store.svelte.js';
import ItemIcon from '../components/item-icon/ItemIcon.svelte';
import MenuIcon from '../pages/settings/menu-editor/MenuIcon.svelte';
import {type ResolvedGroup, type ResolvedItem, defaultMenuLayout, resolveMenu} from './menu/menu-layout.js';

const services = getHostServices();
const registry = services.registry;
const menu = services.menu;
const mobileQuery = mobileMediaQuery();

let isMobile = $state(mobileQuery.matches);
let sidebarElement: HTMLElement | undefined;

// The nav is inert whenever the current mode hides it: mobile drawer closed, or desktop
// collapsed. Tracked as a derived value so the focus rescue below also covers mode flips
// (e.g. resizing to mobile with focus inside the still-expanded sidebar).
const navInert = $derived(
  isMobile ? !appState.mobileSidebarOpen : appState.desktopSidebarCollapsed,
);
// Untracked: only the value at instantiation matters, later changes are picked up by $effect.
let previousNavInert = untrack(() => isMobile ? !appState.mobileSidebarOpen : appState.desktopSidebarCollapsed);

const handleBreakpointChange = (event: MediaQueryListEvent): void => {
  isMobile = event.matches;

  // A phone turned past the breakpoint gets the desktop menu: the open flag must not wait there for the way back.
  if (!isMobile) {
    appState.mobileSidebarOpen = false;
  }
};

// Until the device has answered, the menu is unknown: only Settings is drawn. After a failed read the default is drawn.
const rows = $derived.by(() => {
  if (menu.loadState !== 'ready' && menu.loadState !== 'failed') {
    return [];
  }

  const items = getMenuNavItems(registry);

  return resolveMenu(menu.layout ?? defaultMenuLayout(items), items, menu.knownIcons);
});

const currentPath = $derived.by(() => {
  return services.router.current?.route.pathname
    ?? globalThis.location.pathname;
});

function normalizePath(pathname: string): string {
  const withoutTrailingSlash = pathname.length > 1 && pathname.endsWith('/')
    ? pathname.slice(0, -1)
    : pathname;

  return withoutTrailingSlash.toLowerCase();
}

function isActive(route: string): boolean {
  const current = normalizePath(currentPath);
  const target = normalizePath(route);

  return target === '/'
    ? current === '/'
    : current === target || current.startsWith(`${target}/`);
}

function groupHoldsCurrentPage(group: ResolvedGroup<MenuNavItem>): boolean {
  return group.items.some((row) => row.kind === 'item' && isActive(row.item.route));
}

const currentGroupId = $derived.by(() => rows.find((row) => row.kind === 'group' && groupHoldsCurrentPage(row))?.id);

function closeOnMobile(): void {
  if (isMobile) {
    appState.mobileSidebarOpen = false;
  }
}

// The menu opens at the current page, so focus starts there. A closed group that holds the page stands in for it.
function currentPlace(): HTMLElement | null {
  return sidebarElement?.querySelector<HTMLElement>('[aria-current="page"], .mndw-sidebar__group.active') ?? null;
}

function handleWindowKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && isMobile && appState.mobileSidebarOpen) {
    appState.mobileSidebarOpen = false;
  }
}

// Going to a page in a closed group opens it, including when its plugin arrives after the menu. Closing it stays
// possible because collapse state is read untracked and does not trigger this effect.
$effect(() => {
  const groupId = currentGroupId;

  if (groupId !== undefined && untrack(() => menu.isCollapsed(groupId))) {
    untrack(() => menu.setCollapsed(groupId, false));
  }
});

// Back and Forward change the page without a click on a link, and the open menu would cover the page they lead to.
let shownPath = untrack(() => currentPath);

$effect(() => {
  const path = currentPath;

  if (path !== shownPath) {
    shownPath = path;
    appState.mobileSidebarOpen = false;
  }
});

onMount(() => {
  mobileQuery.addEventListener('change', handleBreakpointChange);

  return () => {
    mobileQuery.removeEventListener('change', handleBreakpointChange);
  };
});

$effect(() => {
  const inert = navInert;
  const wasInert = previousNavInert;

  previousNavInert = inert;

  // Focus must not stay on (or inside) a node that just became inert. The toggle is the
  // natural place for it: it is the control that brings the sidebar back.
  if (!wasInert && inert && sidebarElement?.contains(document.activeElement)) {
    document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
  }
});
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#snippet itemLink(row: ResolvedItem<MenuNavItem>)}
  <!-- The link is the trigger, not the icon: only the link takes keyboard focus. -->
  <mndw-tooltip text={row.item.failed ? hostT('nav.page-load-failed') : ''}>
    <a
      href={row.item.route}
      class="mndw-sidebar__link"
      class:active={isActive(row.item.route)}
      aria-current={isActive(row.item.route) ? 'page' : undefined}
      onclick={closeOnMobile}
    >
      <ItemIcon
        id={row.id}
        source={row.item.iconSource}
        active={!navInert}
      />
      {row.item.label}
      {#if row.item.failed}
        <mndw-icon
          class="mndw-sidebar__warning"
          name="circle-alert"
          aria-hidden="true"
        ></mndw-icon>
        <span class="mndw-visually-hidden">{hostT('nav.page-load-failed')}</span>
      {/if}
    </a>
  </mndw-tooltip>
{/snippet}

<nav
  id={SIDEBAR_ID}
  bind:this={sidebarElement}
  class="mndw-sidebar"
  data-locale={appState.locale}
  aria-label={hostT('settings.menu-editor.title')}
  class:collapsed={!isMobile && appState.desktopSidebarCollapsed}
  class:mobile-collapsed={isMobile && !appState.mobileSidebarOpen}
  inert={navInert}
  use:focusTrap={{
    enabled: isMobile && appState.mobileSidebarOpen,
    initialFocus: currentPlace,
  }}
  {@attach scrollbar({overscroll: 'contain'})}
>
  <!-- The nav draws the bar; its column layout lives on this plain child. -->
  <div class="mndw-sidebar__list">
    {#each rows as row (row.id)}
      {#if row.kind === 'item'}
        {@render itemLink(row)}
      {:else if row.kind === 'separator'}
        {#if row.drawn}
          <hr class="mndw-sidebar__separator" />
        {/if}
      {:else if row.drawn}
        {@const open = !menu.isCollapsed(row.id)}
        <button
          type="button"
          id="{SIDEBAR_ID}-group-{row.id}"
          class="mndw-sidebar__group"
          class:active={!open && groupHoldsCurrentPage(row)}
          aria-expanded={open}
          aria-controls="{SIDEBAR_ID}-items-{row.id}"
          onclick={() => menu.setCollapsed(row.id, open)}
        >
          <MenuIcon
            icon={row.icon}
            reserve
          />
          <span class="mndw-sidebar__group-title">{row.title}</span>
          <mndw-icon
            class="mndw-sidebar__chevron"
            name={open ? 'chevron-down' : 'chevron-right'}
            aria-hidden="true"
          ></mndw-icon>
        </button>
        <div
          id="{SIDEBAR_ID}-items-{row.id}"
          class="mndw-sidebar__group-items"
          role="group"
          aria-labelledby="{SIDEBAR_ID}-group-{row.id}"
          hidden={!open}
        >
          {#each row.items as child (child.id)}
            {#if child.kind === 'item'}
              {@render itemLink(child)}
            {:else if child.drawn}
              <hr class="mndw-sidebar__separator" />
            {/if}
          {/each}
        </div>
      {/if}
    {/each}

    <div class="mndw-sidebar__spacer"></div>
    <a
      href={HOST_PATHS.settings}
      class="mndw-sidebar__link"
      class:active={isActive(HOST_PATHS.settings)}
      aria-current={isActive(HOST_PATHS.settings) ? 'page' : undefined}
      onclick={closeOnMobile}
    >
      <ItemIcon id="host:settings" />
      {hostT('nav.settings')}
    </a>
  </div>
</nav>

<style>
.mndw-sidebar__group {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  width: 100%;
  min-height: var(--mndw-target-min);
  padding: 0.5rem 1rem;
  border: 0;
  background: none;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
  text-align: start;
  cursor: pointer;
}

.mndw-sidebar__group:hover {
  background: color-mix(in srgb, var(--mndw-accent) 10%, transparent);
}

.mndw-sidebar__group.active {
  background: color-mix(in srgb, var(--mndw-accent) 16%, transparent);
  color: var(--mndw-accent);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-sidebar__group-title {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.mndw-sidebar__chevron {
  flex-shrink: 0;
  width: 1rem;
  height: 1rem;
}

.mndw-sidebar__group-items .mndw-sidebar__link {
  padding-inline-start: 1.75rem;
}

/* 720px matches MOBILE_BREAKPOINT_PX in layout/breakpoint.ts. The links get the same sizes in styles/global.css. */
@media (max-width: 720px) {
  .mndw-sidebar__group {
    gap: 0.75rem;
    min-height: var(--mndw-control-h-lg);
    font: var(--mndw-type-heading-2);
    font-weight: var(--mndw-weight-normal);
  }

  .mndw-sidebar__group-items .mndw-sidebar__link {
    padding-inline-start: 2rem;
  }
}

.mndw-sidebar__warning {
  width: 1rem;
  height: 1rem;
  vertical-align: middle;
}

.mndw-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
