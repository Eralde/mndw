<script lang="ts">
import {onDestroy, onMount} from 'svelte';
import type {MndwInput, MndwSelect, MndwSwitch} from '@mndw/ui';
import HistoryStorage from './HistoryStorage.svelte';
import PaletteManager from './palette-manager/PaletteManager.svelte';
import {confirmHost} from '../../services/overlay/host-overlay.js';
import {appState} from '../../state/app.svelte.js';
import {getHostServices} from '../../host-services-context.js';
import {
  type ControllerTestResult,
  type PersistentRciCapability,
  PersistentRciSessionError,
  type PersistentSupport,
} from '../../services/persistent-rci-session.service.js';

interface CapabilityState {
  visible: boolean;
  available: boolean;
  /** Undefined until the auth mode is known: the plugin list flags nothing then. */
  controllerSupport: PersistentSupport | undefined;
}

interface Props {
  onCapabilityStateChange: (state: CapabilityState) => void;
}

const TELEMETRY_SAVE_TOAST_KEY = 'settings.telemetry.save';
const TOKENLESS_TOGGLE_TOAST_KEY = 'settings.router-access.toggle';
const CONTROLLER_TEST_TOAST_KEY = 'settings.controller.test';
const CONTROLLER_SAVE_TOAST_KEY = 'settings.controller.save';
const CONTROLLER_CLEAR_TOAST_KEY = 'settings.controller.clear';
const CONTROLLER_RECHECK_TOAST_KEY = 'settings.controller.recheck';
const CLIENT_LINKS_FORGET_TOAST_KEY = 'settings.client-links.forget';

let {onCapabilityStateChange}: Props = $props();
const services = getHostServices();
const toast = services.toast;
const locale = services.locale;
const persistentRci = services.persistentRci;
const hostT = locale.hostT;

let persistentCapability = $state<PersistentRciCapability | null>(null);
let persistentAuth = $derived.by(() => persistentCapability?.controller.auth ?? 'unknown');

let controllerSessionConfigured = $derived.by(() => {
  const support = persistentCapability?.controller.support;

  return support === 'supported' || support === 'invalid';
});

let controllerTokenInvalid = $derived(persistentCapability?.controller.support === 'invalid');

let controllerTokenPlaceholder = $derived.by(() => {
  if (controllerTokenInvalid) {
    return hostT('settings.controller-token-invalid-placeholder');
  }

  return controllerSessionConfigured
    ? hostT('settings.controller-token-set-placeholder')
    : '';
});

let themePreference = $state(services.theme.getThemePreference());

$effect(() =>
  services.theme.subscribeThemePreference((preference) => {
    themePreference = preference;
  })
);

let persistentEnabled = $state(false);
let persistentLoading = $state(true);
let persistentActionLoading = $state(false);
let forgettingClientLinks = $state(false);
let controllerToken = $state('');
let controllerResult = $state<ControllerTestResult | null>(null);
let capabilityPollController: AbortController | null = null;
let destroyed = false;
let telemetryEnabled = $state(false);
let telemetryLoading = $state(true);
let telemetryKnown = $state(false);
let telemetryError = $state('');
let unsubscribeTelemetryGathering: (() => void) | undefined;
// Mirrors daemon `SessionPresent()` for telemetry availability.
let telemetrySessionPresent = $derived.by(() => {
  const support = persistentCapability?.controller.support;

  return persistentCapability?.controller.enabled === true
    && (support === 'supported' || support === 'invalid');
});
let extenders = $derived(
  persistentCapability?.controller.support === 'supported'
    ? persistentCapability.extenders
    : [],
);
// The firmware's mode names that have a translation; any other is shown as the device names it.
const deviceModeName = (active: string): string => {
  switch (active) {
    case 'extender':
      return hostT('settings.device-mode-extender');
    case 'ap':
      return hostT('settings.device-mode-ap');
    default:
      return active;
  }
};
// Why this device has no extenders to list: it is not a router, its firmware has no mws component, or mndwd has
// not read that yet. Empty on a router with the component, and when mndwd sends no device facts.
let noExtenderReasons = $derived.by((): string[] => {
  const device = persistentCapability?.device;

  if (device === undefined || (device.mode === 'router' && device.mwsComponent === 'present')) {
    return [];
  }

  const reasons: string[] = [];

  if (device.mode === 'other') {
    reasons.push(hostT('settings.device-not-router', {mode: deviceModeName(device.active ?? '')}));
  }

  if (device.mwsComponent === 'missing') {
    reasons.push(hostT('settings.device-no-mws-component'));
  }

  if (reasons.length === 0) {
    reasons.push(hostT('settings.device-mode-unknown'));
  }

  return reasons;
});
let extendersWithoutAccess = $derived(
  extenders.filter((extender) => {
    return !extender.eligible || extender.state !== 'live';
  }).length,
);

$effect(() => {
  onCapabilityStateChange({
    visible: persistentAuth !== 'unknown',
    available: persistentCapability?.controller.support === 'supported',
    controllerSupport: persistentAuth === 'unknown' ? undefined : persistentCapability?.controller.support,
  });
});

onMount(() => {
  subscribeToTelemetryGathering();
  void refreshPersistentCapability();
  void refreshTelemetry();
});

onDestroy(() => {
  destroyed = true;
  controllerToken = '';

  capabilityPollController?.abort();

  capabilityPollController = null;

  unsubscribeTelemetryGathering?.();

  unsubscribeTelemetryGathering = undefined;
});

async function refreshPersistentCapability(): Promise<void> {
  persistentLoading = true;

  try {
    const capability = await persistentRci.getCapability();

    if (destroyed) {
      return;
    }

    persistentCapability = capability;
    persistentEnabled = persistentCapability.controller.enabled
      || persistentCapability.controller.support === 'needs-token';

    startCapabilityPolling();
  } catch {
    if (destroyed) {
      return;
    }
    persistentCapability = null;
    persistentEnabled = false;
  } finally {
    if (!destroyed) {
      persistentLoading = false;
    }
  }
}

async function refreshTelemetry(): Promise<void> {
  telemetryLoading = true;
  telemetryError = '';
  try {
    const result = await services.mgmtClient.getTelemetry();

    if (destroyed) {
      return;
    }

    telemetryEnabled = result.enabled;
    telemetryKnown = true;
  } catch {
    if (destroyed) {
      return;
    }
    telemetryError = hostT('settings.telemetry-error');
  } finally {
    if (!destroyed) {
      telemetryLoading = false;
    }
  }
}

function subscribeToTelemetryGathering(): void {
  if (unsubscribeTelemetryGathering !== undefined) {
    return;
  }

  unsubscribeTelemetryGathering = services.telemetryGathering.subscribe(() => {
    const gathering = services.telemetryGathering.get();

    if (gathering !== null) {
      telemetryEnabled = gathering.enabled;
    }
  });
}

function setTelemetryEnabled(event: Event): void {
  const next = (event.currentTarget as MndwSwitch).checked;
  const previous = telemetryEnabled;
  telemetryEnabled = next;
  telemetryError = '';
  telemetryLoading = true;
  void services.mgmtClient.setTelemetry(next).then(() => {
    if (destroyed) {
      return;
    }

    // A saved choice is known, also when the first read failed.
    telemetryKnown = true;

    services.telemetryGathering.report(next);
    toast.dismissKey(TELEMETRY_SAVE_TOAST_KEY);
  }).catch(() => {
    if (destroyed) {
      return;
    }

    telemetryEnabled = previous;

    toast.error(
      hostT('settings.telemetry-error'),
      {
        key: TELEMETRY_SAVE_TOAST_KEY,
      },
    );
  }).finally(() => {
    if (!destroyed) {
      telemetryLoading = false;
    }
  });
}

function setPersistentEnabled(event: Event): void {
  persistentEnabled = (event.currentTarget as MndwSwitch).checked;
  controllerResult = null;

  if (!persistentEnabled) {
    controllerToken = '';

    capabilityPollController?.abort();

    capabilityPollController = null;
  }
}

async function setTokenlessEnabled(event: Event): Promise<void> {
  const next = (event.currentTarget as MndwSwitch).checked;
  const previous = persistentCapability?.controller.enabled ?? false;

  persistentActionLoading = true;

  if (persistentCapability) {
    persistentCapability = {
      ...persistentCapability,
      controller: {...persistentCapability.controller, enabled: next},
    };
  }

  try {
    await persistentRci.setEnabled(next);
    if (destroyed) {
      return;
    }
    await refreshPersistentCapability();
    if (destroyed) {
      return;
    }
    toast.dismissKey(TOKENLESS_TOGGLE_TOAST_KEY);
  } catch (error) {
    if (destroyed) {
      return;
    }
    if (persistentCapability) {
      persistentCapability = {
        ...persistentCapability,
        controller: {...persistentCapability.controller, enabled: previous},
      };
    }

    await refreshPersistentCapability();
    if (destroyed) {
      return;
    }
    toast.error(
      persistentErrorMessage(error),
      {
        key: TOKENLESS_TOGGLE_TOAST_KEY,
      },
    );
  } finally {
    if (!destroyed) {
      persistentActionLoading = false;
    }
  }
}

async function forgetClientLinks(): Promise<void> {
  if (forgettingClientLinks) {
    return;
  }

  // Disabled from the click on, so that a second click does not open a second confirmation.
  forgettingClientLinks = true;

  try {
    const confirmed = await confirmHost(
      services.hostOverlay,
      {
        title: hostT('settings.client-links-forget'),
        message: hostT('settings.client-links-forget-confirm'),
        danger: true,
      },
    );

    if (destroyed || !confirmed) {
      return;
    }

    try {
      await services.clients.forgetRememberedLinks();

      // Also when the page was left: the person asked for the deletion and wants to know it happened.
      toast.success(hostT('settings.client-links-forgotten'), {key: CLIENT_LINKS_FORGET_TOAST_KEY});
    } catch {
      // Also when the page was left: the deletion is for privacy, and the toast does not need the page.
      toast.error(hostT('settings.persistent-request-failed'), {key: CLIENT_LINKS_FORGET_TOAST_KEY});
    }
  } finally {
    if (!destroyed) {
      forgettingClientLinks = false;
    }
  }
}

function setControllerToken(event: Event): void {
  controllerToken = (event.currentTarget as MndwInput).value;
}

function persistentErrorMessage(error: unknown): string {
  if (error instanceof PersistentRciSessionError) {
    if (error.code === 'RCI_TOKEN_INVALID') {
      return hostT('settings.controller-token-rejected');
    }
    if (error.code === 'RCI_FIRMWARE_UNSUPPORTED') {
      return hostT('settings.firmware-unsupported');
    }
    if (error.code === 'RCI_DEVICE_UNREACHABLE') {
      return hostT('settings.device-unreachable');
    }
  }

  return hostT('settings.persistent-request-failed');
}

async function testController(): Promise<void> {
  persistentActionLoading = true;
  controllerResult = null;

  try {
    const result = await persistentRci.testController(controllerToken);

    if (destroyed) {
      return;
    }

    showControllerResult(result, CONTROLLER_TEST_TOAST_KEY);
  } catch (error) {
    if (!destroyed) {
      toast.error(
        persistentErrorMessage(error),
        {
          key: CONTROLLER_TEST_TOAST_KEY,
        },
      );
    }
  } finally {
    if (!destroyed) {
      persistentActionLoading = false;
    }
  }
}

async function recheckController(): Promise<void> {
  persistentActionLoading = true;
  controllerResult = null;

  try {
    const result = await persistentRci.recheckController();

    if (destroyed) {
      return;
    }

    if (result.result === 'valid') {
      toast.success(hostT('settings.controller-token-valid'), {key: CONTROLLER_RECHECK_TOAST_KEY});
      await refreshPersistentCapability();
    } else if (result.result === 'unsupported-firmware') {
      toast.error(hostT('settings.firmware-unsupported'), {key: CONTROLLER_RECHECK_TOAST_KEY});
    } else {
      // Still rejected: the alert stays, the toast says the check ran.
      toast.error(hostT('settings.controller-token-rejected'), {key: CONTROLLER_RECHECK_TOAST_KEY});
    }
  } catch (error) {
    if (!destroyed) {
      toast.error(persistentErrorMessage(error), {key: CONTROLLER_RECHECK_TOAST_KEY});
    }
  } finally {
    if (!destroyed) {
      persistentActionLoading = false;
    }
  }
}

async function saveController(): Promise<void> {
  persistentActionLoading = true;
  controllerResult = null;

  try {
    const result = await persistentRci.saveController(controllerToken);

    if (destroyed) {
      return;
    }

    showControllerResult(result, CONTROLLER_SAVE_TOAST_KEY);

    controllerToken = '';

    await refreshPersistentCapability();
  } catch (error) {
    if (!destroyed) {
      toast.error(
        persistentErrorMessage(error),
        {
          key: CONTROLLER_SAVE_TOAST_KEY,
        },
      );
    }
  } finally {
    if (!destroyed) {
      controllerToken = '';
      persistentActionLoading = false;
    }
  }
}

async function clearController(): Promise<void> {
  const confirmed = await confirmHost(
    services.hostOverlay,
    {
      title: hostT('settings.clear-controller-session-title'),
      message: hostT('settings.clear-controller-session-confirm'),
      confirmLabel: hostT('settings.clear-controller-session'),
      danger: true,
    },
  );

  if (destroyed || !confirmed) {
    return;
  }

  persistentActionLoading = true;

  try {
    await persistentRci.clearController();

    if (destroyed) {
      return;
    }

    persistentEnabled = false;
    controllerToken = '';
    controllerResult = null;

    await refreshPersistentCapability();
    if (destroyed) {
      return;
    }
    toast.dismissKey(CONTROLLER_CLEAR_TOAST_KEY);
  } catch (error) {
    if (!destroyed) {
      toast.error(
        persistentErrorMessage(error),
        {
          key: CONTROLLER_CLEAR_TOAST_KEY,
        },
      );
    }
  } finally {
    if (!destroyed) {
      persistentActionLoading = false;
    }
  }
}

function showControllerResult(
  result: ControllerTestResult,
  toastKey: string,
): void {
  controllerResult = result;

  if (result.result === 'valid') {
    toast.success(hostT('settings.controller-token-valid'), {key: toastKey});
  } else if (result.result === 'unreachable') {
    toast.error(hostT('settings.device-unreachable'), {key: toastKey});
  } else {
    toast.dismissKey(toastKey);
  }
}

function handleThemeChange(event: Event): void {
  const value = (event.currentTarget as MndwSelect).value;

  if (value === 'light' || value === 'dark' || value === 'system') {
    services.theme.setThemePreference(value);
  }
}

function handleLocaleChange(event: Event): void {
  if (appState.localeSwitchPending) {
    return;
  }

  void locale.setLocale((event.currentTarget as MndwSelect).value).catch(() => {});
}

function focusBackgroundRouterAccess(event: MouseEvent): void {
  event.preventDefault();

  const section = document.getElementById('mndw-background-router-access');

  if (!section) {
    return;
  }

  section.scrollIntoView({behavior: 'smooth', block: 'start'});
  section.focus({preventScroll: true});
}

function startCapabilityPolling(): void {
  capabilityPollController?.abort();

  if (!persistentCapability || !capabilityNeedsPolling(persistentCapability)) {
    capabilityPollController = null;
    return;
  }

  const controller = new AbortController();
  capabilityPollController = controller;

  void pollCapability(controller.signal);
}

function capabilityNeedsPolling(capability: PersistentRciCapability): boolean {
  return capability.controller.support === 'invalid'
    || capability.extenders.some((extender) => {
      return extender.state === 'establishing' || extender.state === 'dead';
    });
}

async function pollCapability(signal: AbortSignal): Promise<void> {
  let deadSince: number | null = null;

  while (
    !signal.aborted && persistentCapability
    && capabilityNeedsPolling(persistentCapability)
  ) {
    // @dprint-ignore
    if (persistentCapability.extenders.some((extender) => extender.state === 'establishing')) {
      deadSince = null;
    } else if (deadSince === null) {
      deadSince = Date.now();
    } else if (Date.now() - deadSince >= 60_000) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timeout = window.setTimeout(resolve, 2_000);

      signal.addEventListener(
        'abort',
        () => {
          window.clearTimeout(timeout);
          resolve();
        },
        {once: true},
      );
    });

    if (signal.aborted) {
      return;
    }

    try {
      persistentCapability = await persistentRci.getCapability();
    } catch {
      // Keep polling through transient capability fetch failures.
    }
  }
}
</script>

<div
  class="mndw-general-settings"
  data-locale={appState.locale}
>
  <section>
    <h2>{hostT('settings.appearance')}</h2>
    <mndw-field label={hostT('settings.theme.label')}>
      <mndw-select
        id="mndw-theme-select"
        value={themePreference}
        onchange={handleThemeChange}
      >
        <mndw-option value="system">
          {hostT('settings.theme.system')}
        </mndw-option>
        <mndw-option value="light">
          {hostT('settings.theme.light')}
        </mndw-option>
        <mndw-option value="dark">
          {hostT('settings.theme.dark')}
        </mndw-option>
      </mndw-select>
    </mndw-field>
    <mndw-field label={hostT('settings.language.label')}>
      <mndw-select
        value={appState.locale}
        aria-busy={appState.localeSwitchPending}
        onchange={handleLocaleChange}
      >
        <mndw-option value="en">
          {hostT('settings.language.english')}
        </mndw-option>
        <mndw-option value="ru">
          {hostT('settings.language.russian')}
        </mndw-option>
        {#if locale.getAvailableLocales().includes('en-XA')}
          <mndw-option value="en-XA">Pseudo (en-XA)</mndw-option>
        {/if}
      </mndw-select>
      {#if appState.localeSwitchPending}
        <span role="status">{hostT('settings.language.pending')}</span>
      {/if}
    </mndw-field>
  </section>

  <PaletteManager />

  <section>
    <h2>{hostT('settings.device')}</h2>
    {#if appState.deviceInfo}
      <ul>
        <li>
          <strong>{hostT('settings.name')}</strong>
          {appState.deviceInfo.deviceName}
        </li>
        <li>
          <strong>{hostT('settings.vendor')}</strong>
          {appState.deviceInfo.vendor}
        </li>
        <li>
          <strong>{hostT('settings.firmware')}</strong>
          {appState.deviceInfo.firmwareVersion}
        </li>
      </ul>
    {:else}
      <p>{hostT('settings.device-unavailable')}</p>
    {/if}
  </section>

  <section
    id="mndw-background-router-access"
    aria-label={hostT('settings.persistent-rci-title')}
    tabindex="-1"
  >
    <h2>{hostT('settings.persistent-rci-title')}</h2>
    <p>{hostT('settings.persistent-rci-description')}</p>
    {#if persistentLoading}
      <mndw-spinner label={hostT('settings.persistent-loading')}></mndw-spinner>
    {:else}
      {#if persistentAuth === 'unknown'}
        <div
          class="mndw-alert mndw-alert--danger mndw-general-settings__notice"
          role="alert"
        >
          <p>{hostT('settings.persistent-state-unavailable')}</p>
          <mndw-button
            variant="secondary"
            onclick={() => void refreshPersistentCapability()}
          >
            {hostT('common.retry')}
          </mndw-button>
        </div>
      {:else if persistentAuth === 'none'}
        <mndw-field label={hostT('settings.persistent-tokenless-toggle')}>
          <mndw-switch
            id="mndw-persistent-rci-enabled"
            layout="responsive"
            checked={persistentCapability?.controller.enabled ?? false}
            disabled={persistentActionLoading}
            onchange={(event: Event) => void setTokenlessEnabled(event)}
          >
          </mndw-switch>
        </mndw-field>
        <p>{hostT('settings.persistent-tokenless-description')}</p>
      {:else}
        <mndw-field label={hostT('settings.configure-persistent')}>
          <mndw-switch
            id="mndw-persistent-rci-enabled"
            layout="responsive"
            checked={persistentEnabled}
            disabled={persistentLoading || persistentActionLoading}
            onchange={setPersistentEnabled}
          >
          </mndw-switch>
        </mndw-field>
        {#if persistentCapability?.store.state === 'disabled'}
          <p role="status">{hostT('settings.persistent-storage-disabled')}</p>
        {:else if persistentCapability?.store.state === 'decrypt-failed'}
          <p role="alert">
            {hostT('settings.persistent-storage-decrypt-failed')}
          </p>
        {/if}
        {#if persistentCapability?.controller.support === 'needs-token'}
          <p role="status">{hostT('settings.persistent-needs-token')}</p>
        {/if}
        {#if controllerTokenInvalid}
          <p
            class="persistent-rci-invalid unsupported-banner"
            role="alert"
          >
            {hostT('settings.controller-token-invalid-alert')}
          </p>
        {/if}
        {#if persistentEnabled
        || persistentCapability?.controller.support === 'needs-token'}
          <mndw-field label={hostT('settings.controller-token')}>
            <mndw-input
              id="mndw-controller-token"
              name="controller-token"
              type="password"
              autocomplete="one-time-code"
              aria-describedby="mndw-controller-token-hint"
              placeholder={controllerTokenPlaceholder}
              value={controllerToken}
              readonly={persistentActionLoading}
              oninput={setControllerToken}
            >
            </mndw-input>
          </mndw-field>
          <p
            id="mndw-controller-token-hint"
            class="persistent-rci-hint"
          >
            {hostT('settings.controller-token-hint')}
          </p>
          <div class="persistent-rci-actions">
            <mndw-button
              variant="secondary"
              disabled={persistentActionLoading || controllerToken === ''}
              onclick={() => void testController()}
            >
              {hostT('settings.test')}
            </mndw-button>
            <mndw-button
              variant="primary"
              disabled={persistentActionLoading || controllerToken === ''}
              onclick={() => void saveController()}
            >
              {hostT('settings.save')}
            </mndw-button>
            {#if controllerTokenInvalid}
              <mndw-button
                variant="secondary"
                disabled={persistentActionLoading}
                onclick={() => void recheckController()}
              >
                {hostT('settings.recheck-controller-token')}
              </mndw-button>
            {/if}
            {#if controllerSessionConfigured}
              <mndw-button
                variant="danger"
                disabled={persistentActionLoading}
                onclick={() => void clearController()}
              >
                {hostT('settings.clear-controller-session')}
              </mndw-button>
            {/if}
          </div>
          {#if controllerResult}
            {#if controllerResult.result === 'unsupported-firmware'}
              <p role="status">
                {hostT('settings.update-firmware-persistent')}
              </p>
            {:else if controllerResult.result === 'invalid-token'}
              <p
                class="unsupported-banner"
                role="alert"
              >
                {hostT('settings.controller-token-rejected')}
              </p>
            {/if}
          {/if}
        {/if}
      {/if}
      {#if persistentCapability?.controller.support === 'supported' && noExtenderReasons.length > 0}
        <p
          class="persistent-rci-no-extenders"
          role="status"
        >
          {hostT('settings.persistent-extenders-unavailable', {reasons: noExtenderReasons.join('; ')})}
        </p>
      {:else if persistentCapability?.controller.support === 'supported'}
        <mndw-accordion class="persistent-rci-extenders">
          <mndw-accordion-item heading-level={3}>
            <span slot="title">
              {#if extendersWithoutAccess > 0}
                {
                  hostT(
                    'settings.persistent-extenders-summary-problems',
                    {
                      count: extenders.length,
                      problems: extendersWithoutAccess,
                    },
                  )
                }
              {:else}
                {
                  hostT(
                    'settings.persistent-extenders-summary',
                    {
                      count: extenders.length,
                    },
                  )
                }
              {/if}
              {#if persistentCapability.stale}
                <span> — {hostT('settings.persistent-enumeration-stale')}</span>
              {/if}
            </span>
            {#if extenders.length > 0}
              <ul>
                {#each extenders as extender (extender.identity)}
                  <li>
                    {extender.name || extender.identity}:
                    {#if !extender.eligible}
                      {hostT(`settings.extender-reason-${extender.reason}`)}
                    {:else}
                      {
                        hostT(
                          `settings.extender-state-${extender.state ?? 'establishing'}`,
                        )
                      }
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
          </mndw-accordion-item>
        </mndw-accordion>
      {/if}
      <!-- The last part of the block, after the extenders too: it is about a file on the device, not about the token or
           the extenders above it. Offered whenever the switch is, also while it is off: the file stays on the device
           then (it is used again when the features are turned back on), and whoever turns them off for privacy wants
           to be able to delete it. -->
      {#if persistentAuth !== 'unknown'}
        <div class="client-links">
          <h3>{hostT('settings.client-links-title')}</h3>
          <p>{hostT('settings.client-links-description')}</p>
          <mndw-button
            variant="secondary"
            disabled={forgettingClientLinks}
            onclick={() => void forgetClientLinks()}
          >
            {hostT('settings.client-links-forget')}
          </mndw-button>
        </div>
      {/if}
    {/if}
  </section>

  <section
    id="mndw-telemetry"
    aria-label={hostT('settings.telemetry-label')}
  >
    <h2>{hostT('settings.telemetry-label')}</h2>
    <mndw-field label={hostT('settings.telemetry-toggle')}>
      <mndw-switch
        id="mndw-telemetry-enabled"
        layout="responsive"
        checked={telemetryEnabled}
        disabled={telemetryLoading || !telemetrySessionPresent}
        onchange={setTelemetryEnabled}
      >
      </mndw-switch>
    </mndw-field>
    <p>{hostT('settings.telemetry-description')}</p>
    {#if !telemetrySessionPresent}
      <p>
        {hostT('settings.telemetry-session-note')}
        <a
          href="#mndw-background-router-access"
          onclick={focusBackgroundRouterAccess}
          class="mndw-link"
        >
          {hostT('settings.telemetry-session-link')}
        </a>
      </p>
    {/if}
    <p>{hostT('settings.telemetry-wear-note')}</p>
    {#if telemetryError}
      <div
        class="mndw-alert mndw-alert--danger mndw-general-settings__notice"
        role="alert"
      >
        <p>{telemetryError}</p>
        <mndw-button
          variant="secondary"
          onclick={() => void refreshTelemetry()}
        >
          {hostT('common.retry')}
        </mndw-button>
      </div>
    {/if}
    <HistoryStorage telemetryEnabled={telemetryKnown ? telemetryEnabled : undefined} />
  </section>
</div>

<style>
.mndw-general-settings mndw-field {
  margin: 0.75rem 0;
}

/* Layout only. `.mndw-alert--danger` owns the box and the severity colors. */
.mndw-general-settings__notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  overflow-wrap: anywhere;
}

.mndw-general-settings__notice p {
  margin: 0;
}

.persistent-rci-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin: 0.75rem 0;
}

.persistent-rci-hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

/* A group of its own at the end of the section: the line and the distance say it is not part of the token or the
   extenders above. */
.client-links {
  margin-top: var(--mndw-space-5);
  padding-top: var(--mndw-space-4);
  border-top: var(--mndw-border-w) solid var(--mndw-border);
}

.client-links h3 {
  margin-bottom: var(--mndw-space-2);
}

.client-links p {
  margin-bottom: var(--mndw-space-3);
}

.persistent-rci-extenders {
  margin-top: 1.5rem;
}

.unsupported-banner {
  padding: 0.75rem;
  color: var(--mndw-color-on-danger, #fff);
  background: var(--mndw-color-danger, #a00);
}
</style>
