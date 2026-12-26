// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

const mobileState = vi.hoisted(() => ({
  matches: false,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
}));

vi.mock('../../layout/breakpoint.js', () => ({
  MOBILE_BREAKPOINT_PX: 720,
  mobileMediaQuery: vi.fn(() => mobileState),
}));

// hostT is only used for the dismiss/region labels here; echo the key back.
vi.mock('../../services/host-i18n.svelte.js', () => ({
  hostT: (key: string) => key,
}));

const {ToastStore} = await import('../../services/toast/toast.svelte.js');
const ToastHost = (await import('./ToastHost.svelte')).default;

describe('ToastHost', () => {
  let target: HTMLElement;
  let store: InstanceType<typeof ToastStore>;
  let app: ReturnType<typeof mount> | undefined;

  beforeEach(() => {
    mobileState.matches = false;
    target = document.createElement('div');

    document.body.appendChild(target);

    store = new ToastStore();
  });

  afterEach(() => {
    if (app) {
      void unmount(app);
      app = undefined;
    }

    store.clear();
    target.remove();
  });

  function render(): void {
    app = mount(ToastHost, {target, props: {store}});

    flushSync();
  }

  it('renders nothing when there are no toasts', () => {
    render();
    expect(target.querySelector('.mndw-toast-host')).toBeNull();
  });

  it('renders a toast with its message and severity class', () => {
    store.error('boom');
    render();

    const toastEl = target.querySelector('.mndw-toast');

    expect(toastEl?.textContent).toContain('boom');
    expect(toastEl?.classList.contains('mndw-alert--danger')).toBe(true);
    expect(toastEl?.getAttribute('role')).toBe('alert');
  });

  it('renders plugin labels with the message and omits labels on host toasts', () => {
    store.show({message: 'plugin message', pluginLabel: 'Demo plugin', duration: 0});
    store.show({message: 'host message', duration: 0});
    render();

    const labels = target.querySelectorAll('.mndw-toast__plugin-label');

    expect(labels).toHaveLength(1);
    expect(labels[0]?.textContent).toBe('Demo plugin');
    expect(target.querySelector('.mndw-toast')?.textContent).toContain('Demo plugin');
    expect(target.textContent).toContain('host message');
  });

  it('uses the status role for non-error toasts', () => {
    store.success('done');
    render();

    const toastEl = target.querySelector('.mndw-toast');

    expect(toastEl?.classList.contains('mndw-alert--success')).toBe(true);
    expect(toastEl?.getAttribute('role')).toBe('status');
  });

  it('renders warning toasts with the warning alert style and status role', () => {
    store.show({message: 'warning', variant: 'warning'});
    render();

    const toastEl = target.querySelector('.mndw-toast');

    expect(toastEl?.classList.contains('mndw-alert--warning')).toBe(true);
    expect(toastEl?.getAttribute('role')).toBe('status');
  });

  it('renders and fires an action button', () => {
    const onAction = vi.fn();

    store.error('failed', {action: {label: 'Retry', onAction}});
    render();

    const button = target.querySelector<HTMLButtonElement>('.mndw-toast__action');

    expect(button?.textContent).toBe('Retry');
    button?.click();

    expect(onAction).toHaveBeenCalledOnce();
  });

  it('disables a busy action and exposes aria-busy', () => {
    store.error('failed', {action: {label: 'Retry', onAction: vi.fn(), busy: true}});
    render();

    const button = target.querySelector<HTMLButtonElement>('.mndw-toast__action');

    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-busy')).toBe('true');
  });

  it('removes a toast when its dismiss button is clicked', () => {
    store.error('boom');
    render();

    const button = target.querySelector<HTMLButtonElement>('.mndw-toast__dismiss');

    button?.click();
    flushSync();

    expect(target.querySelector('.mndw-toast')).toBeNull();
    expect(store.toasts).toHaveLength(0);
  });

  it('applies the mobile modifier and lowers the cap on a mobile viewport', () => {
    mobileState.matches = true;

    const setMax = vi.spyOn(store, 'setMaxToasts');

    store.info('hi');
    render();

    expect(target.querySelector('.mndw-toast-host--mobile')).not.toBeNull();
    expect(setMax).toHaveBeenCalledWith(3);
  });

  it('places the desktop host below the header so the language picker, theme toggle and Log out stay reachable', () => {
    const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'ToastHost.svelte'), 'utf8');
    const rule = source.match(/\n\.mndw-toast-host\s*\{([^}]*)\}/u)?.[1] ?? '';

    const globalCss = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../styles/global.css'), 'utf8');

    expect(rule).toMatch(/top:\s*calc\(var\(--mndw-header-height\)\s*\+/u);
    // Declared outside any media query: on desktop an undefined variable would void the whole `top`.
    expect(globalCss).toMatch(/^:root\s*\{[^}]*--mndw-header-height:\s*[\d.]+rem;/mu);
  });
});
