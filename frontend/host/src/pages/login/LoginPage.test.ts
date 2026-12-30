// @vitest-environment happy-dom
import {deepActiveElement, defineMndwUi} from '@mndw/ui';
import type {LoginDetails} from '@rci-tools/core';
import {type Observable, Subject, of, throwError} from 'rxjs';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const ACCEPTED = {success: true, protocol: null} as const satisfies LoginDetails;
const REJECTED = {success: false, reason: 'rejected', protocol: null} as const satisfies LoginDetails;
const UNAVAILABLE = {success: false, reason: 'unavailable', protocol: null} as const satisfies LoginDetails;

const login = vi.fn<(user: string, password: string) => Observable<LoginDetails>>();
const initAuthenticated = vi.fn<() => Promise<void>>();

vi.mock('../../services/rci.service.js', () => ({
  createRciService: () => ({loginDetailed: (user: string, password: string) => login(user, password)}),
}));
vi.mock('../../services/init-auth.js', () => ({
  initAuthenticated: (): Promise<void> => initAuthenticated(),
}));

import LoginPage from './LoginPage.svelte';
import ruCatalog from '../../i18n/ru.json';
import {ToastStore} from '../../services/toast/toast.svelte.js';
import {appState, beginAuthRun, resetToLogin} from '../../state/app.svelte.js';
import {createHostServices} from '../../host-services.js';
import {createHostServicesContext} from '../../host-services-context.js';

type LoginInput = HTMLElement & {
  value: string;
  disabled: boolean;
  updateComplete: Promise<unknown>;
};

// The Russian wording is read from the catalog, so these tests prove the page uses the key (not English text)
// without pinning the final wording a second time.
function ruText(key: keyof typeof ruCatalog.login): string {
  return ruCatalog.login[key];
}

// Only the auth-run helpers need a store here; the page under test mutes its own graph's store.
const toast = new ToastStore();

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;

function render(context = createHostServicesContext(createHostServices())): void {
  target = document.createElement('div');

  document.body.appendChild(target);

  component = mount(LoginPage, {target, context});
}

function inputs(): LoginInput[] {
  return [...target.querySelectorAll<LoginInput>('mndw-input')];
}

function type(element: HTMLElement & {value: string}, value: string): void {
  element.value = value;

  element.dispatchEvent(new Event('input', {bubbles: true}));
  flushSync();
}

function submit(): void {
  target.querySelector('form')?.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
  flushSync();
}

function chooseLocale(select: HTMLElement & {value: string}, value: string): void {
  select.value = value;

  select.dispatchEvent(new Event('change', {bubbles: true}));
  flushSync();
}

function pressEnter(element: HTMLElement): void {
  element.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, composed: true}));
  flushSync();
}

// The app defines the kit before mounting (`startup.ts`), which is what makes Svelte assign
// properties rather than attributes on these elements — so the test registers it too.
beforeAll(() => {
  defineMndwUi();
});

beforeEach(() => {
  login.mockReset();
  initAuthenticated.mockReset();
  initAuthenticated.mockResolvedValue(undefined);

  appState.authenticated = false;
  appState.locale = 'en';
  appState.localeSwitchPending = false;
  appState.loginError = null;
  appState.loginUsername = '';
});

afterEach(() => {
  vi.restoreAllMocks();
  void unmount(component);
  document.body.innerHTML = '';
});

describe('LoginPage', () => {
  it.each([
    {locale: 'en', hint: 'Use the device\'s administrator username and password.'},
    {locale: 'ru', hint: 'Используйте логин и пароль администратора устройства.'},
  ])('shows the router credential hint in $locale', ({locale, hint}) => {
    appState.locale = locale;

    render();

    expect(target.textContent).toContain(hint);
  });

  it.each([
    {locale: 'en' as const, next: 'ru' as const},
    {locale: 'ru' as const, next: 'en' as const},
  ])('offers the language names before authentication under the $locale UI', ({locale, next}) => {
    appState.locale = locale;

    const setLocale = vi.fn().mockResolvedValue(undefined);
    const services = createHostServices();

    render(createHostServicesContext({...services, locale: {...services.locale, setLocale}}));

    const select = target.querySelector<HTMLElement & {value: string}>('.mndw-login__locale-select');
    const options = [...target.querySelectorAll('mndw-option')];

    expect(select).not.toBeNull();
    expect(select?.value).toBe(locale);
    expect(options.map((option) => option.textContent?.trim())).toEqual(['English', 'Русский']);

    if (select === null) {
      throw new Error('locale select not rendered');
    }

    chooseLocale(select, next);

    expect(setLocale).toHaveBeenCalledWith(next);
  });

  it('keeps the language selector focused while a locale loads', async () => {
    const switchControl: {finish?: () => void} = {};
    const switching = new Promise<void>((resolve) => {
      switchControl.finish = resolve;
    });
    const setLocale = vi.fn(async (locale: string): Promise<void> => {
      appState.localeSwitchPending = true;

      flushSync();
      await switching;
      appState.locale = locale;
      appState.localeSwitchPending = false;

      flushSync();
    });
    const services = createHostServices();

    render(createHostServicesContext({...services, locale: {...services.locale, setLocale}}));

    const select = target.querySelector<
      HTMLElement & {value: string; disabled: boolean; updateComplete: Promise<unknown>}
    >(
      '.mndw-login__locale-select',
    );
    const username = inputs()[0];

    await Promise.all([select?.updateComplete, username.updateComplete]);
    await vi.waitFor(() => {
      expect(deepActiveElement()).toBe(username.shadowRoot?.querySelector('input'));
    });

    select?.focus();

    if (select === null) {
      throw new Error('locale select not rendered');
    }

    chooseLocale(select, 'ru');

    expect(select?.disabled).toBe(false);
    expect(select?.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(select);

    switchControl.finish?.();
    await setLocale.mock.results[0]?.value;
    flushSync();

    expect(select?.getAttribute('aria-busy')).toBe('false');
    expect(target.querySelector('.mndw-login')?.getAttribute('data-locale')).toBe('ru');
    expect(document.activeElement).toBe(select);
  });

  it('focuses the username input after it upgrades', async () => {
    render();

    const username = inputs()[0];

    await customElements.whenDefined('mndw-input');
    await username.updateComplete;

    const innerInput = username.shadowRoot?.querySelector('input');

    await vi.waitFor(() => {
      expect(deepActiveElement()).toBe(innerInput);
    });

    expect(deepActiveElement()).toBe(innerInput);
  });

  it('keeps focus on the language selector when it is focused before the input upgrades', async () => {
    const originalWhenDefined = customElements.whenDefined.bind(customElements);
    let finishInputUpgrade: (constructor: CustomElementConstructor) => void = () => {};
    const inputUpgrade = new Promise<CustomElementConstructor>((resolve) => {
      finishInputUpgrade = resolve;
    });

    vi.spyOn(customElements, 'whenDefined').mockImplementation((name) => {
      if (name === 'mndw-input') {
        return inputUpgrade;
      }

      return originalWhenDefined(name);
    });

    render();

    const select = target.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>(
      '.mndw-login__locale-select',
    );
    const username = inputs()[0];
    const inputConstructor = customElements.get('mndw-input');

    await select?.updateComplete;
    select?.focus();
    expect(inputConstructor).toBeDefined();

    if (!inputConstructor) {
      throw new Error('mndw-input was not defined');
    }

    finishInputUpgrade(inputConstructor);
    await inputUpgrade;
    await username.updateComplete;

    expect(document.activeElement).toBe(select);
  });

  it('renders both credentials as kit text controls inside labelled fields', async () => {
    render();

    const fields = [...target.querySelectorAll<HTMLElement & {label: string; updateComplete: Promise<unknown>}>(
      'mndw-field',
    )];

    await Promise.all(fields.map(async (field) => field.updateComplete));

    // No native inputs of its own: the two credentials are `<mndw-input>` hosts now, and each
    // input's own `<input>` lives inside its shadow root. `label` is a property, not an attribute —
    // `<mndw-field>` does not reflect it — so the real check is the label element it renders.
    expect(target.querySelectorAll('input')).toHaveLength(0);
    expect(fields.map((field) => field.label)).toEqual(['Username', 'Password']);
    // `stringContaining`, because field's own required marker is a hidden node inside the label.
    expect([...target.querySelectorAll('label.mndw-field__label')].map((label) => label.textContent))
      .toEqual([expect.stringContaining('Username'), expect.stringContaining('Password')]);
    expect(inputs()).toHaveLength(2);
    expect(inputs()[1].getAttribute('type')).toBe('password');
    expect(inputs()[0].getAttribute('autocomplete')).toBe('username');
    expect(inputs()[1].getAttribute('autocomplete')).toBe('current-password');
  });

  it('points each field label at the control it names', async () => {
    render();

    const fields = [...target.querySelectorAll<HTMLElement & {updateComplete: Promise<unknown>}>('mndw-field')];

    await Promise.all(fields.map(async (field) => field.updateComplete));

    const labels = [...target.querySelectorAll<HTMLLabelElement>('label.mndw-field__label')];

    expect(labels).toHaveLength(2);

    for (const [index, label] of labels.entries()) {
      expect(label.htmlFor).not.toBe('');
      expect(label.htmlFor).toBe(inputs()[index].id);
    }
  });

  it('submits what the user typed', () => {
    login.mockReturnValue(of(ACCEPTED));
    render();

    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();

    expect(login).toHaveBeenCalledWith('admin', 'secret');
  });

  it('submits on Enter only after both credentials are filled', () => {
    login.mockReturnValue(of(ACCEPTED));
    render();

    pressEnter(inputs()[0]);
    expect(login).not.toHaveBeenCalled();

    type(inputs()[0], 'admin');
    pressEnter(inputs()[0]);
    expect(login).not.toHaveBeenCalled();

    type(inputs()[1], 'secret');
    pressEnter(inputs()[1]);

    expect(login).toHaveBeenCalledWith('admin', 'secret');
  });

  it('authenticates and initialises on a successful login', () => {
    login.mockReturnValue(of(ACCEPTED));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();

    expect(appState.authenticated).toBe(true);
    expect(initAuthenticated).toHaveBeenCalledWith();
  });

  it('announces rejected credentials as a danger alert without moving focus', async () => {
    login.mockReturnValue(of(REJECTED));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'wrong');

    const password = inputs()[1];

    await password.updateComplete;
    password.focus();
    pressEnter(password);

    const alert = target.querySelector('.mndw-alert');

    expect(alert?.className).toBe('mndw-alert mndw-alert--danger');
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('Invalid credentials');
    expect(target.querySelector('.mndw-login__error')).toBeNull();
    expect(appState.authenticated).toBe(false);
    expect(deepActiveElement()).toBe(password.shadowRoot?.querySelector('input'));
  });

  it('announces an unavailable router as a connection failure', () => {
    login.mockReturnValue(of(UNAVAILABLE));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();

    expect(target.querySelector('.mndw-alert')?.textContent?.trim()).toBe('Connection failed');
  });

  it('retries an unavailable router with unchanged credentials when Enter is pressed', () => {
    login
      .mockReturnValueOnce(of(UNAVAILABLE))
      .mockReturnValueOnce(of(ACCEPTED));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');

    pressEnter(inputs()[1]);

    expect(target.querySelector('.mndw-alert')?.textContent?.trim()).toBe('Connection failed');
    expect(target.querySelector('mndw-button')?.disabled).toBe(false);

    pressEnter(inputs()[1]);

    expect(login).toHaveBeenCalledTimes(2);
    expect(login).toHaveBeenNthCalledWith(2, 'admin', 'secret');
  });

  it('keeps the username and error in app state when authenticated initialization fails', async () => {
    login.mockReturnValue(of(ACCEPTED));
    initAuthenticated.mockRejectedValueOnce(new Error('offline'));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');

    submit();

    // The submitting instance is unmounted by the failure (App swaps to its loading branch on
    // success), so the retry affordances travel through appState for the next LoginPage mount.
    await vi.waitFor(() => {
      expect(appState.loginError).toBe('Connection failed');
    });
    expect(appState.loginUsername).toBe('admin');
    expect(appState.authenticated).toBe(false);
  });

  it('ignores a login init failure after a newer auth run starts', async () => {
    login.mockReturnValue(of(ACCEPTED));

    let rejectInitialization: (error: Error) => void = () => {};
    const initialization = new Promise<void>((_, reject) => {
      rejectInitialization = reject;
    });

    initAuthenticated.mockImplementation(() => {
      beginAuthRun(toast);

      return initialization;
    });
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();

    resetToLogin(toast);

    appState.authenticated = true;

    beginAuthRun(toast);
    rejectInitialization(new Error('stale failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(appState.authenticated).toBe(true);
    expect(appState.loginError).toBeNull();
    expect(appState.loginUsername).toBe('');
  });

  it('disables both controls and the button while the request is in flight', () => {
    const pending = new Subject<LoginDetails>();

    login.mockReturnValue(pending.asObservable());
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();

    expect(inputs().every((control) => control.disabled)).toBe(true);
    expect(target.querySelector('mndw-button')?.disabled).toBe(true);
    expect(target.querySelector('mndw-button')?.textContent?.trim()).toBe('Logging in…');

    pending.next(REJECTED);
    flushSync();

    expect(inputs().some((control) => control.disabled)).toBe(false);
    expect(target.querySelector('mndw-button')?.textContent?.trim()).toBe('Log in');
  });

  it('does not resubmit rejected credentials until a field changes', () => {
    login.mockReturnValue(of(REJECTED));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'wrong');
    submit();

    expect(login).toHaveBeenCalledTimes(1);

    submit();
    pressEnter(inputs()[1]);
    expect(login).toHaveBeenCalledTimes(1);

    type(inputs()[0], 'admin2');
    submit();
    expect(login).toHaveBeenCalledTimes(2);

    submit();
    expect(login).toHaveBeenCalledTimes(2);

    type(inputs()[1], 'correct');
    submit();
    expect(login).toHaveBeenCalledTimes(3);
  });

  it('names the page by one heading that holds the logo, not by blue text', () => {
    render();

    const headings = target.querySelectorAll('h1');
    const logo = headings[0]?.querySelector('[role="img"]');

    expect(headings).toHaveLength(1);
    expect(logo?.getAttribute('aria-label')).toBe('mndw');
    expect(headings[0]?.textContent?.trim()).toBe('');
  });

  it('marks the Login button for extra spacing below the fields', () => {
    render();

    expect(target.querySelector('mndw-button')?.classList.contains('mndw-login__submit')).toBe(true);
  });

  it('clears a previous error when the form is resubmitted', () => {
    login.mockReturnValue(of(REJECTED));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'wrong');
    submit();

    expect(target.querySelector('.mndw-alert')).not.toBeNull();

    const pending = new Subject<LoginDetails>();

    login.mockReturnValue(pending.asObservable());
    type(inputs()[0], 'admin2');
    submit();

    expect(target.querySelector('.mndw-alert')).toBeNull();
  });
});

const buttonOf = (): (HTMLElement & {disabled: boolean}) | null => target.querySelector('mndw-button');
const fieldsOf = (): Array<HTMLElement & {error: string; updateComplete: Promise<unknown>}> => [
  ...target.querySelectorAll<HTMLElement & {error: string; updateComplete: Promise<unknown>}>('mndw-field'),
];

describe('LoginPage empty fields', () => {
  it('says the same in Russian', async () => {
    appState.locale = 'ru';

    render();
    submit();

    const fields = fieldsOf();

    await Promise.all(fields.map(async (field) => field.updateComplete));

    expect(fields.map((field) => field.error)).toEqual([
      ruText('username-required'),
      ruText('password-required'),
    ]);
  });

  it('keeps the button enabled before any input', () => {
    render();

    expect(buttonOf()?.disabled).toBe(false);
  });

  it('marks both empty fields when the button is pressed with nothing typed', async () => {
    render();
    submit();

    const fields = fieldsOf();

    await Promise.all(fields.map(async (field) => field.updateComplete));

    expect(login).not.toHaveBeenCalled();
    expect(fields.map((field) => field.error)).toEqual(['Enter your username.', 'Enter your password.']);
    expect(inputs().map((control) => control.getAttribute('aria-invalid'))).toEqual(['true', 'true']);
  });

  it('marks only the field that is empty, treating a blank username as empty', async () => {
    render();
    type(inputs()[0], '   ');
    type(inputs()[1], 'secret');
    submit();

    const fields = fieldsOf();

    await Promise.all(fields.map(async (field) => field.updateComplete));

    expect(fields.map((field) => field.error)).toEqual(['Enter your username.', '']);
    expect(inputs().map((control) => control.getAttribute('aria-invalid'))).toEqual(['true', null]);
  });

  it('marks empty fields on Enter as well', () => {
    render();
    pressEnter(inputs()[0]);

    expect(login).not.toHaveBeenCalled();
    expect(fieldsOf().map((field) => field.error)).toEqual(['Enter your username.', 'Enter your password.']);
  });

  it('moves focus to the first empty field', async () => {
    render();
    type(inputs()[0], 'admin');
    await inputs()[1].updateComplete;
    submit();

    expect(deepActiveElement()).toBe(inputs()[1].shadowRoot?.querySelector('input'));
  });
});

describe('LoginPage field marks', () => {
  it('clears a field mark as soon as that field changes and leaves the other one', async () => {
    render();
    submit();
    type(inputs()[0], 'admin');

    const fields = fieldsOf();

    await Promise.all(fields.map(async (field) => field.updateComplete));

    expect(fields.map((field) => field.error)).toEqual(['', 'Enter your password.']);
    expect(inputs()[0].getAttribute('aria-invalid')).toBeNull();
  });

  it('clears the password mark as soon as the password changes and leaves the username one', async () => {
    render();
    submit();
    type(inputs()[1], 'secret');

    const fields = fieldsOf();

    await Promise.all(fields.map(async (field) => field.updateComplete));

    expect(fields.map((field) => field.error)).toEqual(['Enter your username.', '']);
    expect(inputs()[1].getAttribute('aria-invalid')).toBeNull();
  });
});

const alertOf = (): HTMLElement | null => target.querySelector('.mndw-alert');
const retryLineOf = (): HTMLElement | null => target.querySelector('.mndw-alert .mndw-login__hint');

function rejectOnce(): void {
  login.mockReturnValue(of(REJECTED));
  render();
  type(inputs()[0], 'admin');
  type(inputs()[1], 'wrong');
  submit();
}

describe('LoginPage rejected credentials', () => {
  it('keeps the button enabled after a rejection and says what to change inside the alert', () => {
    rejectOnce();

    expect(buttonOf()?.disabled).toBe(false);
    expect(alertOf()?.getAttribute('role')).toBe('alert');
    expect(retryLineOf()?.textContent?.trim()).toBe('Change the username or password to try again.');
    expect(alertOf()?.textContent).toContain('Invalid credentials');
    expect(target.querySelector('[role="status"]')).toBeNull();
  });

  it('drops the retry line when either field changes', () => {
    rejectOnce();
    type(inputs()[1], 'wrong2');

    expect(retryLineOf()).toBeNull();
  });

  it('says the same in Russian', () => {
    appState.locale = 'ru';

    rejectOnce();

    expect(alertOf()?.textContent).toContain(ruText('invalid-credentials'));
    expect(retryLineOf()?.textContent?.trim()).toBe(ruText('change-to-retry'));
  });

  it('announces the alert again when a press is ignored because of the block', () => {
    rejectOnce();

    const first = alertOf();

    submit();

    expect(login).toHaveBeenCalledTimes(1);
    expect(alertOf()).not.toBeNull();
    expect(alertOf()).not.toBe(first);
    expect(retryLineOf()).not.toBeNull();

    const second = alertOf();

    pressEnter(inputs()[1]);

    expect(login).toHaveBeenCalledTimes(1);
    expect(alertOf()).not.toBe(second);
  });

  it('does not re-insert the alert when nothing was ignored', () => {
    rejectOnce();

    const first = alertOf();

    type(inputs()[1], 'wrong2');

    expect(alertOf()).toBe(first);
  });

  it('ignores a second press while a request is in flight', () => {
    login.mockReturnValue(new Subject<LoginDetails>().asObservable());
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();
    submit();

    expect(login).toHaveBeenCalledTimes(1);
    expect(fieldsOf().map((field) => field.error)).toEqual(['', '']);
  });
});

describe('LoginPage lifetime', () => {
  it('drops a pending login result when the page is gone', () => {
    const pending = new Subject<LoginDetails>();

    login.mockReturnValue(pending);
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();
    void unmount(component);

    pending.next(ACCEPTED);

    expect(appState.authenticated).toBe(false);
    expect(initAuthenticated).not.toHaveBeenCalled();
  });
});

describe('LoginPage unavailable router', () => {
  it('shows a connection failure without asking for other credentials', () => {
    login.mockReturnValue(of(UNAVAILABLE));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();

    expect(alertOf()?.textContent?.trim()).toBe('Connection failed');
    expect(retryLineOf()).toBeNull();
    expect(buttonOf()?.disabled).toBe(false);
  });

  it('sends the same pair again on the next press', () => {
    login.mockReturnValueOnce(of(UNAVAILABLE)).mockReturnValueOnce(of(ACCEPTED));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();
    submit();

    expect(login).toHaveBeenCalledTimes(2);
    expect(login).toHaveBeenNthCalledWith(2, 'admin', 'secret');
  });

  it('treats an unexpected stream error as a connection failure and does not block', () => {
    login.mockReturnValue(throwError(() => new Error('offline')));
    render();
    type(inputs()[0], 'admin');
    type(inputs()[1], 'secret');
    submit();

    expect(alertOf()?.textContent?.trim()).toBe('Connection failed');
    expect(retryLineOf()).toBeNull();

    submit();

    expect(login).toHaveBeenCalledTimes(2);
  });
});
