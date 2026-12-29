<script lang="ts">
import {type MndwInput, type MndwSelect, deepActiveElement} from '@mndw/ui';
import {onDestroy, onMount} from 'svelte';
import type {Subscription} from 'rxjs';
import {initAuthenticated} from '../../services/init-auth.js';
import {appState, getAuthRunGeneration, resetToLogin} from '../../state/app.svelte.js';
import {hostT} from '../../services/host-i18n.svelte.js';
import {getHostServices} from '../../host-services-context.js';
import Logo from '../../components/logo/Logo.svelte';

const services = getHostServices();

// A failed authenticated initialization unmounts the submitting LoginPage instance (App flips
// to its loading branch as soon as credentials are accepted), so the failure message and the
// kept username travel through appState instead of this instance's local state.
let username = $state(appState.loginUsername);
let password = $state('');
let error = $state(appState.loginError ?? '');
let loading = $state(false);
// Set by a rejection and kept until a field changes, so the same wrong pair is not sent twice.
let loginBlocked = $state(false);
// Counts presses ignored by the block. Each one re-inserts the alert so a screen reader reads it again.
let blockedPresses = $state(0);
let usernameError = $state('');
let passwordError = $state('');

// Held so a login still in flight when the page goes away cannot touch app state afterwards.
let loginSubscription: Subscription | undefined;

onDestroy(() => {
  loginSubscription?.unsubscribe();
});

appState.loginUsername = '';
appState.loginError = null;
let usernameInput:
  | (HTMLElement & {updateComplete: Promise<unknown>})
  | undefined;
let passwordInput: HTMLElement | undefined;

onMount(() => {
  let mounted = true;

  const focusUsername = async (): Promise<void> => {
    await customElements.whenDefined('mndw-input');

    const input = usernameInput;

    if (!mounted || !input) {
      return;
    }

    await input.updateComplete;

    if (!mounted) {
      return;
    }

    const activeElement = deepActiveElement();

    if (activeElement === null || activeElement === document.body) {
      input.focus();
    }
  };

  void focusUsername();

  return () => {
    mounted = false;
  };
});

function hasCredentials(): boolean {
  return username.trim() !== '' && password !== '';
}

// The button stays enabled, so a press has to say what is wrong instead of doing nothing.
function markEmptyFields(): void {
  usernameError = username.trim() === '' ? hostT('login.username-required') : '';
  passwordError = password === '' ? hostT('login.password-required') : '';

  const firstInvalid = usernameError !== '' ? usernameInput : passwordInput;

  firstInvalid?.focus();
}

function handleLocaleChange(event: Event): void {
  if (appState.localeSwitchPending) {
    return;
  }

  void services.locale.setLocale((event.currentTarget as MndwSelect).value).catch(() => {});
}

// `<mndw-input>` reports through its native `input` event rather than a bindable `value`, so the
// two-way flow is explicit: the property writes down, the event reads back up.
function onUsernameInput(e: Event): void {
  username = (e.currentTarget as MndwInput).value;
  usernameError = '';
  loginBlocked = false;
}

function onPasswordInput(e: Event): void {
  password = (e.currentTarget as MndwInput).value;
  passwordError = '';
  loginBlocked = false;
}

function handleKeydown(e: KeyboardEvent): void {
  const target = e.target;
  const source = e.composedPath()[0];

  if (
    e.key !== 'Enter'
    || !(target instanceof HTMLElement)
    || target.localName !== 'mndw-input'
    || source instanceof HTMLButtonElement
  ) {
    return;
  }

  handleSubmit(e);
}

function handleSubmit(e: Event): void {
  e.preventDefault();

  if (loading) {
    return;
  }

  if (loginBlocked) {
    blockedPresses += 1;

    return;
  }

  if (!hasCredentials()) {
    markEmptyFields();

    return;
  }

  loading = true;
  error = '';

  loginSubscription?.unsubscribe();

  loginSubscription = services.rci.loginDetailed(username, password).subscribe({
    next(result) {
      if (result.success) {
        const submittedUsername = username;

        appState.authenticated = true;
        const initialization = initAuthenticated(services);
        const generation = getAuthRunGeneration();

        void initialization.catch(() => {
          if (generation !== getAuthRunGeneration()) {
            return;
          }

          // This instance is unmounted by now (App swaps to its loading branch when
          // authenticated flips true), so the retry affordances go to appState: the next
          // LoginPage mount prefills the username and shows the error. Password never leaves.
          resetToLogin(services.toast);

          appState.loginError = hostT('login.connection-failed');
          appState.loginUsername = submittedUsername;
        });
      } else if (result.reason === 'rejected') {
        error = hostT('login.invalid-credentials');
        loading = false;
        loginBlocked = true;
      } else {
        // The router was unreachable or did not finish the handshake: the same pair may work next time.
        error = hostT('login.connection-failed');
        loading = false;
        loginBlocked = false;
      }
    },
    // The service reports failures as results; this is the fallback for an unexpected stream error.
    error() {
      error = hostT('login.connection-failed');
      loading = false;
      loginBlocked = false;
    },
  });
}
</script>

<div
  class="mndw-login"
  data-locale={appState.locale}
>
  <form
    class="mndw-login__form"
    onsubmit={handleSubmit}
  >
    <mndw-select
      class="mndw-login__locale-select"
      label={hostT('nav.language')}
      value={appState.locale}
      aria-busy={appState.localeSwitchPending}
      onchange={handleLocaleChange}
    >
      <mndw-option value="en">{hostT('settings.language.english')}</mndw-option>
      <mndw-option value="ru">{hostT('settings.language.russian')}</mndw-option>
    </mndw-select>
    <h1 class="mndw-login__title"><Logo /></h1>
    <mndw-field
      label={hostT('login.username')}
      error={usernameError}
    >
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <mndw-input
        bind:this={usernameInput}
        name="username"
        autocomplete="username"
        value={username}
        disabled={loading}
        oninput={onUsernameInput}
        onkeydown={handleKeydown}
      ></mndw-input>
    </mndw-field>
    <mndw-field
      label={hostT('login.password')}
      error={passwordError}
    >
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <mndw-input
        bind:this={passwordInput}
        type="password"
        name="password"
        autocomplete="current-password"
        value={password}
        disabled={loading}
        oninput={onPasswordInput}
        onkeydown={handleKeydown}
      ></mndw-input>
    </mndw-field>
    <p class="mndw-login__hint">{hostT('login.hint')}</p>
    {#key blockedPresses}
      {#if error}
        <div
          class="mndw-alert mndw-alert--danger"
          role="alert"
        >
          {error}
          {#if loginBlocked}
            <p class="mndw-login__hint">{hostT('login.change-to-retry')}</p>
          {/if}
        </div>
      {/if}
    {/key}
    <mndw-button
      class="mndw-login__submit"
      variant="primary"
      type="submit"
      disabled={loading}
    >
      {loading ? hostT('login.logging-in') : hostT('login.submit')}
    </mndw-button>
  </form>
</div>
