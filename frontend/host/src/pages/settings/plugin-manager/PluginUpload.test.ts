// @vitest-environment happy-dom
import {type MndwAccordionItem, type MndwDropzone, type MndwSpinner, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {type ComponentProps, flushSync, mount, unmount} from 'svelte';

import {forgetDaemonLimits, rememberDaemonLimits} from '../../../services/daemon-limits.js';
import type {UploadResult} from '../../../services/mgmt-client.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import PluginUpload from './PluginUpload.svelte';
import uploadSource from './PluginUpload.svelte?raw';
import {PLUGIN_UPLOAD_STORAGE_KEY} from './plugin-upload-state.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import {UPDATE_DIGEST, withPendingUpdate} from '../../../testing/plugin-update.js';

const {context, services, setLocale} = createTestLocaleController();
const toast = services.toast;

const entry: PluginListEntry = {
  type: 'page',
  name: 'network-tools',
  version: '1.0.0',
  label: 'Manifest label',
  entry: 'index.js',
  source: 'upload',
  approval: 'pending',
  enabled: false,
  route: '/network-tools',
  i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
  names: {en: {label: 'Network Tools'}, ru: {label: 'Сетевые инструменты'}},
  backend: {
    routes: {},
  },
};

function mountUpload(overrides: Partial<ComponentProps<typeof PluginUpload>> = {}) {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(
    PluginUpload,
    {
      target,
      context,
      props: {
        uploadFile: vi.fn(),
        onInstalled: vi.fn(),
        onApprove: vi.fn(),
        onDeny: vi.fn(),
        onDismiss: vi.fn(),
        ...overrides,
      },
    },
  );

  flushSync();

  return {component, target};
}

function dropzoneOf(target: HTMLElement): MndwDropzone {
  const found = target.querySelector<MndwDropzone>('mndw-dropzone');

  if (!found) {
    throw new Error('Plugin dropzone was not rendered.');
  }

  return found;
}

async function drop(target: HTMLElement, file: File): Promise<void> {
  const dataTransfer = new DataTransfer();

  dataTransfer.items.add(file);

  const event = new DragEvent('drop', {bubbles: true, cancelable: true});

  Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
  dropzoneOf(target).dispatchEvent(event);
  await Promise.resolve();
  flushSync();
}

async function fileInput(target: HTMLElement): Promise<HTMLInputElement> {
  const dropzone = dropzoneOf(target);

  await dropzone.updateComplete;

  const input = dropzone.shadowRoot?.querySelector<HTMLInputElement>('input[type="file"]');

  if (!input) {
    throw new Error('Plugin ZIP input was not rendered.');
  }

  return input;
}

function zoneOf(dropzone: MndwDropzone): HTMLElement {
  const zone = dropzone.shadowRoot?.querySelector<HTMLElement>('[part="zone"]');

  if (!zone) {
    throw new Error('Plugin dropzone zone was not rendered.');
  }

  return zone;
}

function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void} {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });

  return {
    promise,
    resolve(value: T): void {
      resolve?.(value);
    },
  };
}

describe('PluginUpload', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  beforeEach(() => {
    toast.clear();
    localStorage.clear();
  });

  afterEach(() => {
    forgetDaemonLimits();
    toast.clear();
    localStorage.clear();

    document.body.innerHTML = '';
  });

  it('uploads the same ZIP again after the prior upload fails', async () => {
    const file = new File(['plugin'], 'plugin.zip', {type: 'application/zip'});
    const uploadFile = vi.fn().mockRejectedValue(new Error('offline'));
    const {component, target} = mountUpload({uploadFile});
    const input = await fileInput(target);

    Object.defineProperty(input, 'files', {configurable: true, value: [file]});
    Object.defineProperty(
      input,
      'value',
      {
        configurable: true,
        writable: true,
        value: 'C:\\fakepath\\plugin.zip',
      },
    );
    input.dispatchEvent(new Event('change', {bubbles: true}));

    await vi.waitFor(() => {
      expect(uploadFile).toHaveBeenCalledTimes(1);
      expect(target.querySelector('[role="alert"]')).not.toBeNull();
    });
    expect(input.value).toBe('');

    input.value = 'C:\\fakepath\\plugin.zip';

    input.dispatchEvent(new Event('change', {bubbles: true}));

    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
    expect(uploadFile).toHaveBeenNthCalledWith(2, file);

    void unmount(component);
  });

  it('renders the localized dropzone for ZIP files', async () => {
    const {component, target} = mountUpload();
    const dropzone = dropzoneOf(target);

    expect(dropzone.accept).toBe('.zip');
    expect(dropzone.multiple).toBe(false);
    expect(dropzone.disabled).toBe(false);
    expect(dropzone.heading).toBe('Upload a plugin');
    expect(dropzone.hint).toBe('Drag a plugin ZIP here or');
    expect(dropzone.browse).toBe('Browse');

    await dropzone.updateComplete;

    expect(zoneOf(dropzone).getAttribute('aria-label')).toBe('Upload a plugin. Drag a plugin ZIP here or Browse');

    void unmount(component);
  });

  it('uploads the first file of a drop of several', async () => {
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
    const first = new File(['one'], 'one.zip', {type: 'application/zip'});
    const second = new File(['two'], 'two.zip', {type: 'application/zip'});
    const {component, target} = mountUpload({uploadFile});
    const dataTransfer = new DataTransfer();

    dataTransfer.items.add(first);
    dataTransfer.items.add(second);

    const event = new DragEvent('drop', {bubbles: true, cancelable: true});

    Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
    dropzoneOf(target).dispatchEvent(event);
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledOnce());

    expect(uploadFile).toHaveBeenCalledWith(first);

    void unmount(component);
  });

  it('opens the file picker from Enter and Space on the dropzone', async () => {
    const {component, target} = mountUpload();
    const input = await fileInput(target);
    const click = vi.spyOn(input, 'click');
    const zone = zoneOf(dropzoneOf(target));

    zone.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
    zone.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', bubbles: true, cancelable: true}));

    expect(click).toHaveBeenCalledTimes(2);

    void unmount(component);
  });

  it('disables the dropzone and ignores a drop while an upload is in flight', async () => {
    const uploadFile = vi.fn(() => new Promise<UploadResult>(() => undefined));
    const {component, target} = mountUpload({uploadFile});

    await drop(target, new File(['first'], 'first.zip', {type: 'application/zip'}));
    await dropzoneOf(target).updateComplete;

    const dropzone = dropzoneOf(target);

    expect(dropzone.disabled).toBe(true);
    expect(zoneOf(dropzone).getAttribute('tabindex')).toBe('-1');

    await drop(target, new File(['second'], 'second.zip', {type: 'application/zip'}));

    expect(uploadFile).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('rejects a non-ZIP drop without uploading', async () => {
    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile});

    await drop(target, new File(['plugin'], 'plugin.tar.gz', {type: 'application/gzip'}));

    expect(uploadFile).not.toHaveBeenCalled();
    expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('ZIP');
    expect(target.querySelector('.mndw-alert--danger')?.getAttribute('role')).toBe('alert');

    void unmount(component);
  });

  it('shows the localized upload limit the daemon reported', async () => {
    const limit = 2 * 1024 * 1024;

    rememberDaemonLimits({maxUploadBytes: limit, opkgTimeoutMs: 180_000});

    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile});
    const file = new File([new Uint8Array(limit + 1)], 'plugin.zip', {type: 'application/zip'});

    try {
      await setLocale('en');
      await drop(target, file);

      expect(uploadFile).not.toHaveBeenCalled();
      expect(target.querySelector('.mndw-alert--danger')?.textContent).toBe(
        'The ZIP file exceeds the 2 MiB upload limit.',
      );

      await setLocale('ru');
      await drop(target, file);

      expect(target.querySelector('.mndw-alert--danger')?.textContent).toBe(
        'Размер ZIP-файла превышает лимит загрузки 2 МБ.',
      );
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('updates upload labels and validation errors after a locale commit', async () => {
    const {component, target} = mountUpload();

    try {
      await setLocale('ru');
      flushSync();

      const dropzone = dropzoneOf(target);

      expect(dropzone.heading).toBe('Загрузка плагина');
      expect(dropzone.hint).toBe('Перетащите ZIP плагина сюда или');
      expect(dropzone.browse).toBe('Выбрать файл');

      await drop(target, new File(['plugin'], 'plugin.tar.gz', {type: 'application/gzip'}));

      expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('Выберите ZIP-файл.');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('accepts a mipsel archive when firmware reports mips but mndwd reports the mipsel target', async () => {
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, backendTarget: 'mipsel'});

    try {
      await drop(target, new File(['plugin'], 'sample-plugin-mipsel.zip', {type: 'application/zip'}));

      expect(uploadFile).toHaveBeenCalledOnce();
      expect(target.querySelector('.mndw-alert--danger')).toBeNull();
    } finally {
      await unmount(component);
    }
  });

  it('rejects an archive with a target suffix that mismatches the daemon backend target', async () => {
    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile, backendTarget: 'mipsel'});

    try {
      await drop(target, new File(['plugin'], 'sample-plugin-mips.zip', {type: 'application/zip'}));

      expect(uploadFile).not.toHaveBeenCalled();
      expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('mipsel');
    } finally {
      await unmount(component);
    }
  });

  it('shows labeled installed success and notifies manager', async () => {
    const onInstalled = vi.fn();
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onInstalled});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

    expect(onInstalled).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({
        variant: 'success',
        message: 'Installed “Network Tools”.',
      })
    );
    expect(target.querySelector('.mndw-upload__success')).toBeNull();

    void unmount(component);
  });

  it('names an installed plugin from the list in the current language', async () => {
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile});

    try {
      await setLocale('ru');
      await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

      await vi.waitFor(() => expect(toast.toasts[0]?.message).toBe('Плагин «Сетевые инструменты» установлен.'));
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows compatibility warning after a backendless plugin installs', async () => {
    const installedEntry: PluginListEntry = {
      ...entry,
      approval: 'approved',
      enabled: true,
      lock: {sdkVersion: '2.0.0', sharedDependencies: {}},
    };
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry: installedEntry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

    await vi.waitFor(() => {
      expect(toast.toasts[0]?.message).toBe('Installed “Network Tools”.');
    });
    expect(target.textContent).toContain('Version compatibility');
    expect(target.textContent).toContain('Built for @mndw/sdk 2.0.0');
    expect(target.textContent).toContain('You can still install it.');

    void unmount(component);
  });

  it('starts only one upload while an earlier drop is pending', async () => {
    const uploadFile = vi.fn(() => new Promise<UploadResult>(() => undefined));
    const {component, target} = mountUpload({uploadFile});

    await drop(target, new File(['first'], 'first.zip', {type: 'application/zip'}));
    await drop(target, new File(['second'], 'second.zip', {type: 'application/zip'}));

    expect(uploadFile).toHaveBeenCalledOnce();
    expect(target.querySelector<MndwSpinner>('mndw-spinner.mndw-upload__status')?.label).toBe('Uploading plugin…');

    void unmount(component);
  });

  it('ignores a deferred upload result after teardown', async () => {
    const result = deferred<UploadResult>();
    const uploadFile = vi.fn().mockReturnValue(result.promise);
    const onInstalled = vi.fn();
    const onDismiss = vi.fn();
    const openApproval = vi.fn();
    const {component, target} = mountUpload({uploadFile, onInstalled, onDismiss, openApproval});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await unmount(component);
    result.resolve({status: 'pending', entry});
    await new Promise((resolve) => setTimeout(resolve));

    expect(onInstalled).not.toHaveBeenCalled();
    expect(openApproval).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(target.textContent).toBe('');
  });

  it('shows busy feedback then approved success for a pending upload', async () => {
    const onApprove = vi.fn().mockResolvedValue(true);
    const onDeny = vi.fn();
    let resolveApproval: ((decision: 'approve') => void) | undefined;
    const openApproval = vi.fn(
      () =>
        new Promise<'approve'>((resolve) => {
          resolveApproval = resolve;
        }),
    );
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onApprove, onDeny, openApproval});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => {
      expect(target.querySelector('.mndw-upload__status')?.textContent).toBe('Waiting for approval…');
    });
    expect(target.querySelector('.mndw-upload__status')?.getAttribute('role')).toBe('status');

    if (!resolveApproval) {
      throw new Error('Approval modal did not open.');
    }

    resolveApproval('approve');
    await vi.waitFor(() => expect(onApprove).toHaveBeenCalledWith(entry.name));

    expect(onDeny).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(toast.toasts[0]).toMatchObject({
        variant: 'success',
        message: 'Approved “Network Tools”.',
      });
    });
    expect(target.querySelector('.mndw-upload__success')).toBeNull();

    void unmount(component);
  });

  it('names an approved plugin from the list in the current language', async () => {
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const openApproval = vi.fn().mockResolvedValue('approve');
    const {component, target} = mountUpload({
      uploadFile,
      openApproval,
      onApprove: vi.fn().mockResolvedValue(true),
    });

    try {
      await setLocale('ru');
      await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

      await vi.waitFor(() => expect(toast.toasts[0]?.message).toBe('Плагин «Сетевые инструменты» подтверждён.'));
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('denies a pending upload when approval modal denies', async () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const openApproval = vi.fn().mockResolvedValue('deny');
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onApprove, onDeny, openApproval});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(onDeny).toHaveBeenCalledWith(entry.name));

    expect(onApprove).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(target.querySelector('.mndw-upload__status')).toBeNull());
    expect(target.querySelector('.mndw-upload__success')).toBeNull();

    void unmount(component);
  });

  it('does not show approval success when manager rejects approval', async () => {
    const onApprove = vi.fn().mockResolvedValue(false);
    const openApproval = vi.fn().mockResolvedValue('approve');
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onApprove, openApproval});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(onApprove).toHaveBeenCalledWith(entry.name));

    expect(target.querySelector('.mndw-upload__success')).toBeNull();
    await vi.waitFor(() => expect(target.querySelector('.mndw-upload__status')).toBeNull());

    void unmount(component);
  });

  it('notifies dismissal when pending approval modal is dismissed', async () => {
    const onDismiss = vi.fn();
    const openApproval = vi.fn().mockResolvedValue(undefined);
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onDismiss, openApproval});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(onDismiss).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(target.querySelector('.mndw-upload__status')).toBeNull());
    expect(target.querySelector('.mndw-upload__success')).toBeNull();

    void unmount(component);
  });

  it('says nothing of an install while a plugin without a backend waits for the person, and after the dialog is dismissed', async () => {
    const onInstalled = vi.fn();
    const onUploaded = vi.fn();
    let dismiss: (decision: undefined) => void = () => {};
    const openApproval = vi.fn(() => new Promise<undefined>((resolve) => (dismiss = resolve)));
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onInstalled, onUploaded, openApproval});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(openApproval).toHaveBeenCalledOnce());

    expect(onInstalled).not.toHaveBeenCalled();
    expect(onUploaded).not.toHaveBeenCalled();
    expect(toast.toasts).toEqual([]);
    expect(target.querySelector('.mndw-upload__success')).toBeNull();

    dismiss(undefined);
    await vi.waitFor(() => expect(target.querySelector('.mndw-upload__status')).toBeNull());

    expect(onInstalled).not.toHaveBeenCalled();
    expect(onUploaded).not.toHaveBeenCalled();
    expect(toast.toasts).toEqual([]);

    void unmount(component);
  });

  it('aborts a pending approval on teardown without calling manager callbacks', async () => {
    const onApprove = vi.fn();
    const onDismiss = vi.fn();
    let resolveApproval: ((decision: 'approve') => void) | undefined;
    let signal: AbortSignal | undefined;
    const openApproval = vi.fn(
      (_entry: PluginListEntry, approvalSignal?: AbortSignal) =>
        new Promise<'approve'>((resolve) => {
          signal = approvalSignal;
          resolveApproval = resolve;
        }),
    );
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onApprove, onDismiss, openApproval});

    await drop(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(signal).toBeDefined());

    await unmount(component);
    expect(signal?.aborted).toBe(true);

    resolveApproval?.('approve');
    await Promise.resolve();

    expect(onApprove).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });
  describe('collapsible upload', () => {
    const zip = (): File => new File(['plugin'], 'plugin.zip', {type: 'application/zip'});

    async function uploadUi(target: HTMLElement): Promise<{
      item: MndwAccordionItem;
      trigger: HTMLButtonElement;
      panel: HTMLElement;
    }> {
      const item = target.querySelector<MndwAccordionItem>('.mndw-upload mndw-accordion-item');

      if (!item) {
        throw new Error('Upload accordion item was not rendered.');
      }

      await item.updateComplete;

      const trigger = item.shadowRoot?.querySelector<HTMLButtonElement>('[part="trigger"]');
      const panel = item.shadowRoot?.querySelector<HTMLElement>('[part="panel"]');

      if (!trigger || !panel) {
        throw new Error('Upload accordion trigger or panel was not rendered.');
      }

      return {item, trigger, panel};
    }

    async function toggleUpload(target: HTMLElement): Promise<void> {
      const {trigger} = await uploadUi(target);

      trigger.click();
      flushSync();
      await uploadUi(target);
    }

    it('shows a level-3 accordion item expanded by default with nothing stored', async () => {
      const {component, target} = mountUpload();
      const {item, trigger, panel} = await uploadUi(target);
      const heading = item.shadowRoot?.querySelector('[part="heading"]');

      expect(item.localName).toBe('mndw-accordion-item');
      expect(item.headingLevel).toBe(3);
      expect(heading?.getAttribute('role')).toBe('heading');
      expect(heading?.getAttribute('aria-level')).toBe('3');
      expect(item.open).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
      expect(panel.getAttribute('role')).toBe('region');
      expect(panel.getAttribute('aria-labelledby')).toBe(trigger.id);
      expect(panel.hasAttribute('hidden')).toBe(false);
      expect(item.querySelector('[slot="title"]')?.textContent).toContain('Upload plugin');
      expect(item.querySelector('[slot="title"] mndw-icon')?.getAttribute('name')).toBe('upload');
      expect(target.querySelector('mndw-dropzone')?.id).toBe('mndw-plugin-upload');
      expect(item.querySelector('.mndw-plugin-risk-warning')).toBeNull();
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBeNull();

      void unmount(component);
    });

    it('collapses the panel from the trigger and stores closed', async () => {
      const {component, target} = mountUpload();

      await toggleUpload(target);

      const {item, trigger, panel} = await uploadUi(target);

      expect(item.open).toBe(false);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(panel.hasAttribute('hidden')).toBe(true);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');

      void unmount(component);
    });

    it('remembers a collapse across a remount', async () => {
      const first = mountUpload();

      await toggleUpload(first.target);
      void unmount(first.component);

      const second = mountUpload();
      const {item, trigger} = await uploadUi(second.target);

      expect(item.open).toBe(false);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');

      void unmount(second.component);
    });

    it('returns a user-collapsed block opened by a drop to collapsed without writing the stored state', async () => {
      const upload = deferred<UploadResult>();
      const uploadFile = vi.fn().mockReturnValue(upload.promise);
      const {component, target} = mountUpload({uploadFile});
      const instance = component as unknown as {submit: (file: File) => void};

      await toggleUpload(target);
      expect((await uploadUi(target)).item.open).toBe(false);

      instance.submit(zip());
      flushSync();

      const {item} = await uploadUi(target);

      expect(item.open).toBe(true);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');

      upload.resolve({status: 'installed', entry});
      await vi.waitFor(() => expect(item.open).toBe(false));
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');

      void unmount(component);
    });

    it('returns a user-collapsed block opened by the empty-state action to collapsed with focus on the trigger', async () => {
      localStorage.setItem(PLUGIN_UPLOAD_STORAGE_KEY, 'closed');

      const upload = deferred<UploadResult>();
      const uploadFile = vi.fn().mockReturnValue(upload.promise);
      const {component, target} = mountUpload({uploadFile});
      const instance = component as unknown as {submit: (file: File) => void; reveal: () => Promise<void>};
      const {item, trigger} = await uploadUi(target);
      const dropzone = target.querySelector<HTMLElement>('mndw-dropzone');

      if (!dropzone) {
        throw new Error('Plugin dropzone was not rendered.');
      }

      await instance.reveal();
      expect(
        document.activeElement === dropzone
          || dropzone.contains(document.activeElement)
          || dropzone.shadowRoot?.contains(document.activeElement) === true,
      ).toBe(true);
      instance.submit(zip());
      flushSync();
      upload.resolve({status: 'installed', entry});
      await vi.waitFor(() => expect(item.open).toBe(false));

      expect(item.shadowRoot?.activeElement).toBe(trigger);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');

      void unmount(component);
    });

    it('remembers an expansion across a remount', async () => {
      localStorage.setItem(PLUGIN_UPLOAD_STORAGE_KEY, 'closed');

      const first = mountUpload();
      const firstUi = await uploadUi(first.target);

      expect(firstUi.item.open).toBe(false);
      await toggleUpload(first.target);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('open');
      void unmount(first.component);

      const second = mountUpload();
      const {item, trigger} = await uploadUi(second.target);

      expect(item.open).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      void unmount(second.component);
    });

    it('expands the panel in place above the dropzone', async () => {
      const {component, target} = mountUpload();

      await toggleUpload(target);
      await toggleUpload(target);

      const {item, trigger, panel} = await uploadUi(target);

      expect(item.open).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
      expect(item.querySelector('.mndw-plugin-risk-warning')).toBeNull();
      expect(item.querySelector('mndw-dropzone')).not.toBeNull();

      void unmount(component);
    });

    it('keeps an open block open after installing without saving the open state', async () => {
      const onInstalled = vi.fn();
      const onUploaded = vi.fn();
      const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
      const {component, target} = mountUpload({uploadFile, onInstalled, onUploaded});

      await drop(target, zip());

      await vi.waitFor(() => expect(onUploaded).toHaveBeenCalledWith('network-tools'));

      const {item} = await uploadUi(target);

      expect(item.open).toBe(true);
      expect(onInstalled).toHaveBeenCalledOnce();
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBeNull();

      void unmount(component);
    });

    it('keeps an open block open after approving a pending upload without saving the open state', async () => {
      const onUploaded = vi.fn();
      const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
      const openApproval = vi.fn().mockResolvedValue('approve');
      const {component, target} = mountUpload({
        uploadFile,
        openApproval,
        onUploaded,
        onApprove: vi.fn().mockResolvedValue(true),
      });

      await drop(target, zip());

      await vi.waitFor(() => expect(onUploaded).toHaveBeenCalledWith('network-tools'));

      const {item} = await uploadUi(target);

      expect(item.open).toBe(true);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBeNull();

      void unmount(component);
    });

    it('keeps the panel open and shows the error when the upload fails', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new Error('Upload broke'));
      const {component, target} = mountUpload({uploadFile});

      await drop(target, zip());

      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('Upload broke'));
      expect((await uploadUi(target)).item.open).toBe(true);

      void unmount(component);
    });

    it('opens a stored-closed panel for a file handed to submit without saving that as the choice', async () => {
      localStorage.setItem(PLUGIN_UPLOAD_STORAGE_KEY, 'closed');

      const upload = deferred<UploadResult>();
      const uploadFile = vi.fn().mockReturnValue(upload.promise);
      const {component, target} = mountUpload({uploadFile});
      const instance = component as unknown as {submit: (file: File) => void; isBusy: () => boolean};

      expect((await uploadUi(target)).item.open).toBe(false);

      instance.submit(zip());
      flushSync();
      await uploadUi(target);

      expect((await uploadUi(target)).item.open).toBe(true);
      expect(target.querySelector<MndwSpinner>('mndw-spinner.mndw-upload__status')?.label).toContain(
        'Uploading plugin',
      );
      expect(instance.isBusy()).toBe(true);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');

      upload.resolve({status: 'installed', entry});
      await vi.waitFor(() =>
        expect((target.querySelector<MndwAccordionItem>('mndw-accordion-item'))?.open).toBe(false)
      );
      expect(instance.isBusy()).toBe(false);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');

      void unmount(component);

      const second = mountUpload();

      expect((await uploadUi(second.target)).item.open).toBe(false);

      void unmount(second.component);
    });

    it('shows a validation error in a panel opened by submit', async () => {
      localStorage.setItem(PLUGIN_UPLOAD_STORAGE_KEY, 'closed');

      const uploadFile = vi.fn();
      const {component, target} = mountUpload({uploadFile});
      const instance = component as unknown as {submit: (file: File) => void};

      instance.submit(new File(['x'], 'notes.txt'));
      flushSync();
      await uploadUi(target);

      expect((await uploadUi(target)).item.open).toBe(true);
      expect(target.querySelector('[role="alert"]')?.textContent).toContain('Choose a ZIP file.');
      expect(uploadFile).not.toHaveBeenCalled();

      void unmount(component);
    });

    it.each([
      {label: 'denied', decision: 'deny' as const},
      {label: 'dismissed', decision: undefined},
    ])(
      'returns a user-collapsed block opened by a drop to collapsed after the pending upload is $label',
      async ({decision}) => {
        const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
        const openApproval = vi.fn().mockResolvedValue(decision);
        const {component, target} = mountUpload({
          uploadFile,
          openApproval,
          onDeny: vi.fn().mockResolvedValue(true),
          onDismiss: vi.fn(),
        });
        const instance = component as unknown as {submit: (file: File) => void};

        await toggleUpload(target);
        instance.submit(zip());
        flushSync();

        await vi.waitFor(() =>
          expect(target.querySelector<MndwAccordionItem>('mndw-accordion-item')?.open).toBe(false)
        );
        expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');

        void unmount(component);
      },
    );

    it('translates the item title', async () => {
      const {component, target} = mountUpload();

      try {
        await setLocale('ru');
        flushSync();

        expect((await uploadUi(target)).item.querySelector('[slot="title"]')?.textContent).toContain(
          'Загрузить плагин',
        );
      } finally {
        await unmount(component);
        await setLocale('en');
      }
    });

    it('falls back to open with no error on screen when storage throws', async () => {
      const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('access denied');
      });
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('access denied');
      });

      try {
        const {component, target} = mountUpload();

        expect((await uploadUi(target)).item.open).toBe(true);
        expect(target.querySelector('[role="alert"]')).toBeNull();

        await toggleUpload(target);

        expect((await uploadUi(target)).item.open).toBe(false);
        expect(target.querySelector('[role="alert"]')).toBeNull();

        void unmount(component);
      } finally {
        getItem.mockRestore();
        setItem.mockRestore();
      }
    });
  });

  describe('update of an installed plugin', () => {
    const installed = withPendingUpdate({...entry, approval: 'approved', enabled: true});
    const dropUpdate = async (
      decision: 'approve' | 'deny' | undefined,
      callbacks: Partial<ComponentProps<typeof PluginUpload>> = {},
    ) => {
      const openApproval = vi.fn().mockResolvedValue(decision);
      const uploadFile = vi.fn().mockResolvedValue({status: 'update', entry: installed} satisfies UploadResult);
      const mounted = mountUpload({uploadFile, openApproval, ...callbacks});

      await drop(mounted.target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

      return {...mounted, openApproval};
    };

    it('opens the approval modal with the staged update and approves it by digest', async () => {
      const onApprove = vi.fn().mockResolvedValue(true);
      const {component, openApproval} = await dropUpdate('approve', {onApprove});

      await vi.waitFor(() => expect(onApprove).toHaveBeenCalledWith(entry.name, UPDATE_DIGEST));
      expect(openApproval).toHaveBeenCalledWith(installed, expect.any(AbortSignal));
      await vi.waitFor(() =>
        expect(toast.toasts[0]).toMatchObject({variant: 'success', message: 'Updated “Network Tools” to 1.1.0.'})
      );

      void unmount(component);
    });

    it('keeps an open block open after approving an update without saving the open state', async () => {
      const onUploaded = vi.fn();
      const {component, target} = await dropUpdate(
        'approve',
        {
          onApprove: vi.fn().mockResolvedValue(true),
          onUploaded,
        },
      );

      await vi.waitFor(() => expect(onUploaded).toHaveBeenCalledWith('network-tools'));
      flushSync();

      expect(target.querySelector<MndwAccordionItem>('mndw-accordion-item')?.open).toBe(true);
      expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBeNull();

      void unmount(component);
    });

    it('declines the update by digest', async () => {
      const onApprove = vi.fn();
      const onDeny = vi.fn().mockResolvedValue(true);
      const {component} = await dropUpdate('deny', {onApprove, onDeny});

      await vi.waitFor(() => expect(onDeny).toHaveBeenCalledWith(entry.name, UPDATE_DIGEST));
      expect(onApprove).not.toHaveBeenCalled();

      void unmount(component);
    });

    it('leaves the update pending when the modal is dismissed', async () => {
      const onApprove = vi.fn();
      const onDeny = vi.fn();
      const onDismiss = vi.fn();
      const {component} = await dropUpdate(undefined, {onApprove, onDeny, onDismiss});

      await vi.waitFor(() => expect(onDismiss).toHaveBeenCalledOnce());
      expect(onApprove).not.toHaveBeenCalled();
      expect(onDeny).not.toHaveBeenCalled();

      void unmount(component);
    });
  });
});

describe('PluginUpload install from outside', () => {
  interface Outcome {
    error?: string;
  }

  interface Instance {
    install: (start: () => Promise<UploadResult>) => Promise<Outcome>;
  }

  it('runs a caller\'s install through the same flow, tells when it is busy and refuses a second one', async () => {
    const running = deferred<UploadResult>();
    const start = vi.fn().mockReturnValue(running.promise);
    const onBusyChange = vi.fn();
    const onInstalled = vi.fn();
    const {component, target} = mountUpload({onBusyChange, onInstalled});
    const instance = component as unknown as Instance;

    const first = instance.install(start);

    flushSync();
    await instance.install(start);

    expect(start).toHaveBeenCalledOnce();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    // The caller shows the progress at its own row, so the upload area stays quiet.
    expect(target.querySelector('mndw-spinner.mndw-upload__status')).toBeNull();

    running.resolve({status: 'installed', entry});
    await expect(first).resolves.toEqual({});
    flushSync();

    expect(onInstalled).toHaveBeenCalledOnce();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    void unmount(component);
  });

  it('keeps the upload area quiet while a caller\'s install waits for approval', async () => {
    const onApprove = vi.fn().mockResolvedValue(true);
    let resolveApproval: ((decision: 'approve') => void) | undefined;
    const openApproval = vi.fn(
      () =>
        new Promise<'approve'>((resolve) => {
          resolveApproval = resolve;
        }),
    );
    const {component, target} = mountUpload({onApprove, openApproval});
    const instance = component as unknown as Instance;
    const install = instance.install(() => Promise.resolve({status: 'pending', entry} satisfies UploadResult));

    await vi.waitFor(() => expect(openApproval).toHaveBeenCalledOnce());
    flushSync();
    expect(target.querySelector('.mndw-upload__status')).toBeNull();

    resolveApproval?.('approve');
    await install;
    void unmount(component);
  });

  it('hands the failure back to the caller and shows nothing in the upload area', async () => {
    const onBusyChange = vi.fn();
    const {component, target} = mountUpload({onBusyChange});
    const instance = component as unknown as Instance;

    const outcome = await instance.install(() => Promise.reject(new Error('The download broke.')));

    flushSync();

    expect(outcome).toEqual({error: 'The download broke.'});
    expect(target.querySelector('.mndw-alert:not(.mndw-plugin-risk-warning)')).toBeNull();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    void unmount(component);
  });
});

describe('PluginUpload layout', () => {
  // jsdom computes no layout, so the rules are checked in the stylesheet text.
  it('keeps both grids to one shrinkable column and wraps long status and error text', () => {
    for (const selector of ['mndw-upload', 'mndw-upload__panel']) {
      expect(uploadSource).toMatch(
        new RegExp(
          `\\.${selector}\\s*\\{[^}]*display:\\s*grid;[^}]*grid-template-columns:\\s*minmax\\(0, 1fr\\);`,
          'u',
        ),
      );
    }

    expect(uploadSource).toMatch(/\.mndw-upload__status\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    expect(uploadSource).toMatch(/\.mndw-upload > \.mndw-alert\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
  });
});
