// @vitest-environment happy-dom
import {type MndwDropzone, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {type ComponentProps, flushSync, mount, unmount} from 'svelte';

import {MAX_UPLOAD_BYTES} from '../../../constants.js';
import type {UploadResult} from '../../../services/mgmt-client.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import PluginUpload from './PluginUpload.svelte';
import {createTestLocaleController} from '../../../testing/test-locale.js';

const {context, services, setLocale} = createTestLocaleController();
const toast = services.toast;

const entry: PluginListEntry = {
  type: 'page',
  name: 'network-tools',
  version: '1.0.0',
  label: 'Network Tools',
  entry: 'index.js',
  source: 'upload',
  approval: 'pending',
  enabled: false,
  route: '/network-tools',
  backend: {
    routes: {},
  },
};

function mountUpload(overrides: Partial<ComponentProps<typeof PluginUpload>> = {}) {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(PluginUpload, {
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
  });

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
  });

  afterEach(() => {
    toast.clear();
    document.body.innerHTML = '';
  });

  it('explains plugin access and manifest capability limits before upload', () => {
    const {component, target} = mountUpload();
    const warning = target.querySelector('[role="note"]');
    const paragraphs = [...(warning?.querySelectorAll('p') ?? [])].map((paragraph) => paragraph.textContent?.trim());

    expect(warning).not.toBeNull();
    expect(paragraphs).toEqual([
      'Plugins run with full access.',
      'A plugin page runs in this dashboard and can call the router API; if it has a backend, that backend runs on the router as root.',
      'Manifest capabilities describe what the plugin asks for; they are not a sandbox. Install plugins only from authors you trust.',
    ]);
    expect(warning?.classList.contains('mndw-alert--warning')).toBe(true);

    void unmount(component);
  });

  it('uploads the same ZIP again after the prior upload fails', async () => {
    const file = new File(['plugin'], 'plugin.zip', {type: 'application/zip'});
    const uploadFile = vi.fn().mockRejectedValue(new Error('offline'));
    const {component, target} = mountUpload({uploadFile});
    const input = await fileInput(target);

    Object.defineProperty(input, 'files', {configurable: true, value: [file]});
    Object.defineProperty(input, 'value', {
      configurable: true,
      writable: true,
      value: 'C:\\fakepath\\plugin.zip',
    });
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

  it('shows the localized upload limit from the shared byte cap', async () => {
    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile});
    const file = new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], 'plugin.zip', {type: 'application/zip'});

    try {
      await setLocale('en');
      await drop(target, file);

      expect(uploadFile).not.toHaveBeenCalled();
      expect(target.querySelector('.mndw-alert--danger')?.textContent).toBe(
        'The ZIP file exceeds the 10 MiB upload limit.',
      );

      await setLocale('ru');
      await drop(target, file);

      expect(target.querySelector('.mndw-alert--danger')?.textContent).toBe(
        'Размер ZIP-файла превышает лимит загрузки 10 МБ.',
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

  it('rejects a known ping archive when its target mismatches device architecture', async () => {
    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile, architecture: 'mips'});

    await drop(target, new File(['plugin'], 'ping-widget-mipsel.zip', {type: 'application/zip'}));

    expect(uploadFile).not.toHaveBeenCalled();
    expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('mipsel');

    void unmount(component);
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
    expect(target.querySelector('.mndw-upload__status')?.textContent).toBe('Uploading plugin…');
    expect(target.querySelector('.mndw-upload__status')?.getAttribute('role')).toBe('status');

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
  describe('collapsed upload', () => {
    const zip = (): File => new File(['plugin'], 'plugin.zip', {type: 'application/zip'});

    function openButton(target: HTMLElement): HTMLElement {
      const button = target.querySelector<HTMLElement>('.mndw-upload__open');

      if (!button) {
        throw new Error('Upload plugin button was not rendered.');
      }

      return button;
    }

    function openZone(target: HTMLElement): void {
      openButton(target).click();
      flushSync();
    }

    it('shows the full dropzone and no button when plugins are not installed', () => {
      const {component, target} = mountUpload({collapsible: false});

      expect(target.querySelector('mndw-dropzone')).not.toBeNull();
      expect(target.querySelector('[role="note"]')).not.toBeNull();
      expect(target.querySelector('.mndw-upload__open')).toBeNull();
      expect(target.querySelector('.mndw-upload__close')).toBeNull();

      void unmount(component);
    });

    it('collapses the dropzone and the risk warning behind an Upload plugin button', () => {
      const {component, target} = mountUpload({collapsible: true});

      expect(target.querySelector('mndw-dropzone')).toBeNull();
      expect(target.querySelector('[role="note"]')).toBeNull();
      expect(openButton(target).textContent).toContain('Upload plugin');
      expect(openButton(target).getAttribute('aria-expanded')).toBe('false');

      void unmount(component);
    });

    it('expands the dropzone in place with the risk warning and a Close button', () => {
      const {component, target} = mountUpload({collapsible: true});

      openZone(target);

      const panel = target.querySelector('.mndw-upload__panel');

      expect(openButton(target).getAttribute('aria-expanded')).toBe('true');
      expect(openButton(target).getAttribute('aria-controls')).toBe(panel?.id);
      expect(panel?.querySelector('[role="note"]')?.textContent).toContain('Plugins run with full access.');
      expect(panel?.querySelector('mndw-dropzone')).not.toBeNull();
      expect(panel?.querySelector('.mndw-upload__close')?.textContent).toContain('Close');

      void unmount(component);
    });

    it('closes with Close and with the Upload plugin button, keeping the page free of the zone', () => {
      const {component, target} = mountUpload({collapsible: true});

      openZone(target);
      target.querySelector<HTMLElement>('.mndw-upload__close')?.click();
      flushSync();

      expect(target.querySelector('mndw-dropzone')).toBeNull();
      expect(openButton(target).getAttribute('aria-expanded')).toBe('false');

      openZone(target);
      expect(target.querySelector('mndw-dropzone')).not.toBeNull();
      openZone(target);
      expect(target.querySelector('mndw-dropzone')).toBeNull();

      void unmount(component);
    });

    it('uploads from the expanded zone and collapses it once the plugin is installed', async () => {
      const onInstalled = vi.fn();
      const onUploaded = vi.fn();
      const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
      const {component, target} = mountUpload({collapsible: true, uploadFile, onInstalled, onUploaded});

      openZone(target);
      await drop(target, zip());

      await vi.waitFor(() => expect(target.querySelector('mndw-dropzone')).toBeNull());
      expect(onInstalled).toHaveBeenCalledOnce();
      expect(onUploaded).toHaveBeenCalledWith('network-tools');

      void unmount(component);
    });

    it('keeps the zone open and shows the error when the upload fails', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new Error('Upload broke'));
      const {component, target} = mountUpload({collapsible: true, uploadFile});

      openZone(target);
      await drop(target, zip());

      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('Upload broke'));
      expect(target.querySelector('mndw-dropzone')).not.toBeNull();

      void unmount(component);
    });

    it('opens the collapsed zone with its risk warning for a file handed to submit, and shows status and errors', async () => {
      const upload = deferred<UploadResult>();
      const uploadFile = vi.fn().mockReturnValue(upload.promise);
      const {component, target} = mountUpload({collapsible: true, uploadFile});
      const instance = component as unknown as {submit: (file: File) => void; isBusy: () => boolean};

      instance.submit(zip());
      flushSync();

      expect(target.querySelector('[role="note"]')?.textContent).toContain('Plugins run with full access.');
      expect(target.querySelector('mndw-dropzone')).not.toBeNull();
      expect(target.querySelector('.mndw-upload__status')?.textContent).toContain('Uploading plugin');
      expect(instance.isBusy()).toBe(true);

      upload.resolve({status: 'installed', entry});
      await vi.waitFor(() => expect(target.querySelector('mndw-dropzone')).toBeNull());
      expect(instance.isBusy()).toBe(false);

      instance.submit(new File(['x'], 'notes.txt'));
      flushSync();

      expect(target.querySelector('[role="note"]')).not.toBeNull();
      expect(target.querySelector('[role="alert"]')?.textContent).toContain('Choose a ZIP file.');
      expect(uploadFile).toHaveBeenCalledOnce();

      void unmount(component);
    });

    it('collapses after an approved pending upload', async () => {
      const onUploaded = vi.fn();
      const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
      const openApproval = vi.fn().mockResolvedValue('approve');
      const {component, target} = mountUpload({
        collapsible: true,
        uploadFile,
        openApproval,
        onUploaded,
        onApprove: vi.fn().mockResolvedValue(true),
      });

      openZone(target);
      await drop(target, zip());

      await vi.waitFor(() => expect(onUploaded).toHaveBeenCalledWith('network-tools'));
      expect(target.querySelector('mndw-dropzone')).toBeNull();

      void unmount(component);
    });

    it('translates the button and Close', async () => {
      const {component, target} = mountUpload({collapsible: true});

      try {
        await setLocale('ru');
        openZone(target);

        expect(openButton(target).textContent).toContain('Загрузить плагин');
        expect(target.querySelector('.mndw-upload__close')?.textContent).toContain('Закрыть');
      } finally {
        await unmount(component);
        await setLocale('en');
      }
    });
  });
});
