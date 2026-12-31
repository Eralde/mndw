<script lang="ts">
import type {MndwSelect} from '@mndw/ui';
import {onMount} from 'svelte';
import {appState, resetToLogin, toggleSidebar} from '../state/app.svelte.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {getHostServices} from '../host-services-context.js';
import {mobileMediaQuery} from './breakpoint.js';
import {SIDEBAR_ID, SIDEBAR_TOGGLE_ID} from './ids.js';
import Logo from '../components/logo/Logo.svelte';
import {watchTruncation} from '../pages/opkg/truncation.js';

const services = getHostServices();
const mobileQuery = mobileMediaQuery();
const LOGOUT_FLUSH_TIMEOUT_MS = 2000;
let isMobile = $state(mobileQuery.matches);
let themePreference = $state(services.theme.getThemePreference());
let nextThemePreference = $state(services.theme.getNextThemePreference());
// The name is cut with an ellipsis when the row has no room; only then does it take a hint with the full name and
// keyboard focus, so the hint also opens by keyboard and by tap.
let deviceNameTruncated = $state(false);

// The language names of the list. On a phone the closed control shows the code instead; see `.mndw-header__locale-select--code`.
const LOCALE_NAME_KEYS: Record<string, string> = {en: 'settings.language.english', ru: 'settings.language.russian'};
const localeCode = $derived(appState.locale.slice(0, 2).toUpperCase());
// A code alone says little to a screen reader, so the full name of the language in use is the description. The name
// stays "Language", which is also the title of the sheet the select opens. The select forwards `aria-description` to
// its trigger, but its attribute types do not list it, hence the spread.
const localeDescription = $derived.by(() => {
  const key = LOCALE_NAME_KEYS[appState.locale];

  return isMobile && key !== undefined ? {'aria-description': hostT(key)} : {};
});

// The tooltip and icon name the step a click takes, which depends on the OS theme too (see getNextThemePreference).
const nextThemeTitle = $derived(hostT(`nav.${nextThemePreference}-theme`));
// Back to System changes nothing on the page, so that step keeps the icon of the applied theme.
const toggleIcon = $derived.by(() => {
  const showsDark = nextThemePreference === 'system' ? appState.theme === 'light' : nextThemePreference === 'dark';

  return showsDark ? 'moon' : 'sun';
});

$effect(() => {
  const stopPreference = services.theme.subscribeThemePreference((preference) => {
    themePreference = preference;
  });
  const stopNext = services.theme.subscribeNextThemePreference((next) => {
    nextThemePreference = next;
  });

  return () => {
    stopPreference();
    stopNext();
  };
});

onMount(() => {
  const handleBreakpointChange = (event: MediaQueryListEvent): void => {
    isMobile = event.matches;
  };

  mobileQuery.addEventListener('change', handleBreakpointChange);

  return () => {
    mobileQuery.removeEventListener('change', handleBreakpointChange);
  };
});

function handleLocaleChange(event: Event): void {
  if (appState.localeSwitchPending) {
    return;
  }

  void services.locale.setLocale((event.currentTarget as MndwSelect).value).catch(() => {});
}

async function flushBeforeLogout(): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      Promise.all([services.menu.flush(), services.sharedStorage.flush()]),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, LOGOUT_FLUSH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

async function handleLogout(): Promise<void> {
  if (!await services.leaveGuards.requestLogout()) {
    return;
  }

  await flushBeforeLogout();

  try {
    await new Promise<void>((resolve) => {
      services.rci.logout()
        .subscribe({
          next: () => resolve(),
          error: () => resolve(),
        });
    });
  } finally {
    resetToLogin(services.toast);
  }
}
</script>

<header
  class="mndw-header"
  data-locale={appState.locale}
>
  <div class="mndw-header__left">
    <mndw-button
      id={SIDEBAR_TOGGLE_ID}
      variant="ghost"
      class="mndw-header__menu-toggle"
      aria-label={hostT('nav.toggle-menu')}
      aria-expanded={isMobile
      ? appState.mobileSidebarOpen
      : !appState.desktopSidebarCollapsed}
      aria-controls={SIDEBAR_ID}
      onclick={toggleSidebar}
    >
      <mndw-icon name={isMobile && appState.mobileSidebarOpen ? 'x' : 'menu'}></mndw-icon>
    </mndw-button>
    <!-- The logo word and the name stand on one baseline; the CSS aligns them, see `.mndw-header__identity`. -->
    <div class="mndw-header__identity">
      <span class="mndw-header__brand"><Logo /></span>
      {#if appState.deviceInfo}
        <span
          class="mndw-header__divider"
          aria-hidden="true"
        ></span>
        <mndw-tooltip
          class="mndw-header__device-hint"
          placement="bottom"
          text={deviceNameTruncated ? appState.deviceInfo.deviceName : ''}
        >
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <span
            class="mndw-header__device"
            tabindex={deviceNameTruncated ? 0 : undefined}
            {@attach watchTruncation((truncated) => deviceNameTruncated = truncated)}
          >{appState.deviceInfo.deviceName}</span>
        </mndw-tooltip>
      {/if}
    </div>
  </div>
  <div class="mndw-header__right">
    <mndw-select
      class="mndw-header__locale-select"
      class:mndw-header__locale-select--code={isMobile}
      style:--mndw-locale-code={`"${localeCode}"`}
      label={hostT('nav.language')}
      {...localeDescription}
      value={appState.locale}
      aria-busy={appState.localeSwitchPending}
      onchange={handleLocaleChange}
    >
      <!-- The same names Settings uses, each in its own language. -->
      <mndw-option value="en">{hostT('settings.language.english')}</mndw-option>
      <mndw-option value="ru">{hostT('settings.language.russian')}</mndw-option>
    </mndw-select>
    <mndw-tooltip text={nextThemeTitle}>
      <mndw-button
        variant="ghost"
        class="mndw-header__theme-toggle"
        aria-label={hostT('nav.color-theme-state', {theme: hostT(`settings.theme.${themePreference}`)})}
        data-theme-preference={themePreference}
        onclick={services.theme.cycleThemePreference}
      >
        <mndw-icon name={toggleIcon}></mndw-icon>
      </mndw-button>
    </mndw-tooltip>
    <!-- Only the icon shows on mobile; the label is visible on wider screens, so the hint is empty there. -->
    <mndw-tooltip text={isMobile ? hostT('nav.logout') : ''}>
      <mndw-button
        variant="ghost"
        class="mndw-header__logout"
        aria-label={hostT('nav.logout')}
        onclick={handleLogout}
      >
        <mndw-icon name="log-out"></mndw-icon>
        <span class="mndw-header__logout-label">{hostT('nav.logout')}</span>
      </mndw-button>
    </mndw-tooltip>
  </div>
</header>
