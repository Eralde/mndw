// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {type ComponentProps, flushSync, mount, unmount} from 'svelte';

import {forgetDaemonLimits, rememberDaemonLimits} from '../../../services/daemon-limits.js';
import {MgmtError, type UploadResult} from '../../../services/mgmt-client.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import PluginUpload from './PluginUpload.svelte';
import uploadLineSource from './UploadLine.svelte?raw';
import uploadSource from './PluginUpload.svelte?raw';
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

function inputOf(target: HTMLElement): HTMLInputElement {
  const found = target.querySelector<HTMLInputElement>('input[type="file"]');

  if (!found) {
    throw new Error('Plugin file input was not rendered.');
  }

  return found;
}

/** Chooses a file the way the browser's file dialog hands it over. */
async function choose(target: HTMLElement, file: File): Promise<void> {
  const input = inputOf(target);

  Object.defineProperty(input, 'files', {configurable: true, value: [file]});
  input.dispatchEvent(new Event('change', {bubbles: true}));
  // A line of an earlier refusal leaves first, which takes a render.
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

const zipFile = (name = 'plugin.zip'): File => new File(['plugin'], name, {type: 'application/zip'});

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
    forgetDaemonLimits();
    toast.clear();

    document.body.innerHTML = '';
  });

  it('uploads the same ZIP again after the prior upload fails', async () => {
    const file = new File(['plugin'], 'plugin.zip', {type: 'application/zip'});
    const uploadFile = vi.fn().mockRejectedValue(new Error('offline'));
    const {component, target} = mountUpload({uploadFile});
    const input = inputOf(target);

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

  it('takes only the first file when the dialog hands over several', async () => {
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
    const first = new File(['one'], 'one.zip', {type: 'application/zip'});
    const second = new File(['two'], 'two.zip', {type: 'application/zip'});
    const {component, target} = mountUpload({uploadFile});
    const input = inputOf(target);

    Object.defineProperty(input, 'files', {configurable: true, value: [first, second]});
    input.dispatchEvent(new Event('change', {bubbles: true}));
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledOnce());

    expect(uploadFile).toHaveBeenCalledWith(first);

    void unmount(component);
  });

  it('changes nothing when the file dialog is cancelled', async () => {
    const uploadFile = vi.fn();
    const onFileTaken = vi.fn().mockResolvedValue(undefined);
    const {component, target} = mountUpload({uploadFile, onFileTaken});
    const input = inputOf(target);

    Object.defineProperty(input, 'files', {configurable: true, value: []});
    input.dispatchEvent(new Event('change', {bubbles: true}));
    await Promise.resolve();
    flushSync();

    expect(uploadFile).not.toHaveBeenCalled();
    expect(onFileTaken).not.toHaveBeenCalled();
    expect(target.querySelector('.mndw-upload__status')).toBeNull();
    expect(target.querySelector('.mndw-alert')).toBeNull();

    void unmount(component);
  });

  it('opens the browser file dialog for ZIP files only, from the exported call', () => {
    const {component, target} = mountUpload();
    const input = inputOf(target);
    const click = vi.spyOn(input, 'click');

    expect(input.accept).toBe('.zip');
    expect(input.multiple).toBe(false);

    (component as unknown as {chooseFile: () => void}).chooseFile();

    expect(click).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('tells the page the device has the file only after the device answered, and before the approval opens', async () => {
    const order: string[] = [];
    const onFileTaken = vi.fn(() => {
      order.push('taken');

      return Promise.resolve();
    });
    const answer = deferred<UploadResult>();
    const uploadFile = vi.fn(() => {
      order.push('sent');

      return answer.promise;
    });
    const openApproval = vi.fn(() => {
      order.push('approval');

      return Promise.resolve<'approve' | 'deny' | undefined>('deny');
    });
    const {component, target} = mountUpload({uploadFile, onFileTaken, openApproval,
      onDeny: vi.fn().mockResolvedValue(true)});

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledOnce());

    expect(onFileTaken).not.toHaveBeenCalled();
    expect(target.querySelector('.mndw-upload__status')).not.toBeNull();

    answer.resolve({status: 'pending', entry});
    await vi.waitFor(() => expect(openApproval).toHaveBeenCalledOnce());

    expect(order).toEqual(['sent', 'taken', 'approval']);

    void unmount(component);
  });

  it.each([
    ['a file that is not a ZIP', () => new File(['x'], 'notes.txt'), vi.fn()],
    [
      'an answer of the daemon',
      () => zipFile(),
      vi.fn().mockRejectedValue(new MgmtError('bad', 'INVALID_ZIP', undefined, 400)),
    ],
    ['a lost connection', () => zipFile(), vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))],
  ])('does not tell the page the device has the file after %s', async (_name, file, uploadFile) => {
    const onFileTaken = vi.fn().mockResolvedValue(undefined);
    const {component, target} = mountUpload({uploadFile, onFileTaken});

    await choose(target, file());
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

    expect(onFileTaken).not.toHaveBeenCalled();

    void unmount(component);
  });

  it('shows the file name in a progress line while the file is sent, and tells the page it is busy', async () => {
    const onFileBusyChange = vi.fn();
    const uploadFile = vi.fn(() => new Promise<UploadResult>(() => undefined));
    const {component, target} = mountUpload({uploadFile, onFileBusyChange});

    await choose(target, new File(['plugin'], 'my-widget.zip', {type: 'application/zip'}));
    flushSync();

    const line = target.querySelector('.mndw-upload__status');

    expect(line?.textContent?.trim()).toBe('Uploading my-widget.zip…');
    expect(line?.getAttribute('role')).toBe('status');
    expect(onFileBusyChange).toHaveBeenLastCalledWith(true);

    void unmount(component);
  });

  it('writes the progress line in Russian', async () => {
    const uploadFile = vi.fn(() => new Promise<UploadResult>(() => undefined));
    const {component, target} = mountUpload({uploadFile});

    try {
      await setLocale('ru');
      await choose(target, new File(['plugin'], 'my-widget.zip', {type: 'application/zip'}));
      flushSync();

      expect(target.querySelector('.mndw-upload__status')?.textContent?.trim()).toBe('Загрузка my-widget.zip…');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('ignores a second file while the first one is on its way', async () => {
    const uploadFile = vi.fn(() => new Promise<UploadResult>(() => undefined));
    const {component, target} = mountUpload({uploadFile});

    await choose(target, new File(['first'], 'first.zip', {type: 'application/zip'}));
    await choose(target, new File(['second'], 'second.zip', {type: 'application/zip'}));
    flushSync();

    expect(uploadFile).toHaveBeenCalledOnce();
    expect(target.querySelector('.mndw-upload__status')?.textContent).toContain('first.zip');

    void unmount(component);
  });

  it('ignores a second file while the first is still being taken, before its upload has started', async () => {
    const uploadFile = vi.fn()
      .mockRejectedValueOnce(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400))
      .mockReturnValue(new Promise<UploadResult>(() => undefined));
    const {component, target} = mountUpload({uploadFile});

    await choose(target, new File(['bad'], 'bad.zip'));
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

    // Two files in one go: the old line leaves first, and the second one arrives while that happens.
    const input = inputOf(target);

    Object.defineProperty(input, 'files', {configurable: true, value: [new File(['one'], 'one.zip')]});
    input.dispatchEvent(new Event('change', {bubbles: true}));

    expect((component as unknown as {isBusy: () => boolean}).isBusy()).toBe(true);

    Object.defineProperty(input, 'files', {configurable: true, value: [new File(['two'], 'two.zip')]});
    input.dispatchEvent(new Event('change', {bubbles: true}));
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));

    expect((uploadFile.mock.calls[1]?.[0] as File).name).toBe('one.zip');

    void unmount(component);
  });

  it('refuses a file that is not a ZIP without sending it', async () => {
    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile});

    await choose(target, new File(['plugin'], 'plugin.tar.gz', {type: 'application/gzip'}));

    expect(uploadFile).not.toHaveBeenCalled();
    expect(target.querySelector('[role="alert"]')?.textContent).toBe('plugin.tar.gz: Choose a ZIP file.');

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
      await choose(target, file);

      expect(uploadFile).not.toHaveBeenCalled();
      expect(target.querySelector('[role="alert"]')?.textContent).toBe(
        'plugin.zip: The ZIP file exceeds the 2 MiB upload limit.',
      );

      await setLocale('ru');
      await choose(target, file);

      expect(target.querySelector('[role="alert"]')?.textContent).toBe(
        'plugin.zip: Размер ZIP-файла превышает лимит загрузки 2 МБ.',
      );
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('writes the refusal and its buttons in Russian', async () => {
    const {component, target} = mountUpload();

    try {
      await setLocale('ru');
      await choose(target, new File(['plugin'], 'plugin.tar.gz', {type: 'application/gzip'}));
      flushSync();

      expect(target.querySelector('[role="alert"]')?.textContent).toBe('plugin.tar.gz: Выберите ZIP-файл.');
      expect(target.querySelector('mndw-button')?.textContent?.trim()).toBe('Выбрать другой файл');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('refuses an empty file without sending it', async () => {
    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile});

    await choose(target, new File([], 'empty.zip', {type: 'application/zip'}));

    expect(uploadFile).not.toHaveBeenCalled();
    expect(target.querySelector('[role="alert"]')?.textContent?.startsWith('empty.zip: ')).toBe(true);

    void unmount(component);
  });

  it('accepts a mipsel archive when firmware reports mips but mndwd reports the mipsel target', async () => {
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, backendTarget: 'mipsel'});

    try {
      await choose(target, new File(['plugin'], 'sample-plugin-mipsel.zip', {type: 'application/zip'}));

      expect(uploadFile).toHaveBeenCalledOnce();
      expect(target.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await unmount(component);
    }
  });

  it('rejects an archive with a target suffix that mismatches the daemon backend target', async () => {
    const uploadFile = vi.fn();
    const {component, target} = mountUpload({uploadFile, backendTarget: 'mipsel'});

    try {
      await choose(target, new File(['plugin'], 'sample-plugin-mips.zip', {type: 'application/zip'}));

      expect(uploadFile).not.toHaveBeenCalled();
      expect(target.querySelector('[role="alert"]')?.textContent).toContain('mipsel');
    } finally {
      await unmount(component);
    }
  });

  it('shows labeled installed success and notifies manager', async () => {
    const onInstalled = vi.fn();
    const uploadFile = vi.fn().mockResolvedValue({status: 'installed', entry} satisfies UploadResult);
    const {component, target} = mountUpload({uploadFile, onInstalled});

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

    await vi.waitFor(() => expect(onInstalled).toHaveBeenCalledOnce());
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
      await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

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

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

    await vi.waitFor(() => {
      expect(toast.toasts[0]?.message).toBe('Installed “Network Tools”.');
    });
    expect(target.textContent).toContain('Version compatibility');
    expect(target.textContent).toContain('Built for @mndw/sdk 2.0.0');
    expect(target.textContent).toContain('You can still install it.');

    void unmount(component);
  });

  it('ignores a deferred upload result after teardown', async () => {
    const result = deferred<UploadResult>();
    const uploadFile = vi.fn().mockReturnValue(result.promise);
    const onInstalled = vi.fn();
    const onDismiss = vi.fn();
    const openApproval = vi.fn();
    const {component, target} = mountUpload({uploadFile, onInstalled, onDismiss, openApproval});

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await unmount(component);
    result.resolve({status: 'pending', entry});
    await new Promise((resolve) => setTimeout(resolve));

    expect(onInstalled).not.toHaveBeenCalled();
    expect(openApproval).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(target.textContent).toBe('');
  });

  it('keeps the page busy through the approval and then approves a pending upload', async () => {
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
    const onFileBusyChange = vi.fn();
    const {component, target} = mountUpload({uploadFile, onApprove, onDeny, openApproval, onFileBusyChange});

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(openApproval).toHaveBeenCalledOnce());

    expect(onFileBusyChange).toHaveBeenLastCalledWith(true);

    // The approval dialog is on the screen: the line has nothing more to say.
    expect(target.querySelector('.mndw-upload__status')).toBeNull();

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
    await vi.waitFor(() => expect(onFileBusyChange).toHaveBeenLastCalledWith(false));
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
      await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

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

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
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

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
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

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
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

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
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

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(signal).toBeDefined());

    await unmount(component);
    expect(signal?.aborted).toBe(true);

    resolveApproval?.('approve');
    await Promise.resolve();

    expect(onApprove).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });
  describe('a refused file', () => {
    const zip = (name = 'my-widget.zip'): File => new File(['plugin'], name, {type: 'application/zip'});

    it('puts the name and the reason in one alert line with a button to choose another file', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400));
      const {component, target} = mountUpload({uploadFile});

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      expect(target.querySelector('[role="alert"]')?.textContent?.startsWith('my-widget.zip: ')).toBe(true);
      expect(target.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(target.querySelector('mndw-button')?.textContent?.trim()).toBe('Choose another file');

      void unmount(component);
    });

    it('says the name is taken when the daemon answers a conflict', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('exists', 'CONFLICT', undefined, 409));
      const {component, target} = mountUpload({uploadFile});

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      expect(target.querySelector('[role="alert"]')?.textContent).toBe(
        'my-widget.zip: The file was not accepted: a plugin with this name is built into mndw or still waits for approval. Approve or deny the waiting one first.',
      );

      void unmount(component);
    });

    it('says the name is taken in Russian', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('exists', 'CONFLICT', undefined, 409));
      const {component, target} = mountUpload({uploadFile});

      try {
        await setLocale('ru');
        await choose(target, zip());
        await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

        expect(target.querySelector('[role="alert"]')?.textContent).toBe(
          'my-widget.zip: Файл не принят: плагин с таким именем встроен в mndw или ещё ждёт подтверждения. Ожидающий сначала подтвердите или отклоните.',
        );
      } finally {
        await unmount(component);
        await setLocale('en');
      }
    });

    it('says the link broke, and has the list read again, when the browser lost the connection', async () => {
      const onConnectionLost = vi.fn();
      const uploadFile = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      const {component, target} = mountUpload({uploadFile, onConnectionLost});

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      expect(onConnectionLost).toHaveBeenCalledOnce();
      expect(target.querySelector('[role="alert"]')?.textContent).toBe(
        'my-widget.zip: The connection to the device broke during the upload. Check the list: if the plugin is not there, choose the file again.',
      );
      expect(target.textContent).not.toContain('Failed to fetch');

      void unmount(component);
    });

    it('says the link broke in Russian', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      const {component, target} = mountUpload({uploadFile});

      try {
        await setLocale('ru');
        await choose(target, zip());
        await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

        expect(target.querySelector('[role="alert"]')?.textContent).toBe(
          'my-widget.zip: Связь с устройством прервалась во время загрузки. Посмотрите список: если плагина в нём нет, выберите файл ещё раз.',
        );
      } finally {
        await unmount(component);
        await setLocale('en');
      }
    });

    it('does not read the list again for an answer of the daemon', async () => {
      const onConnectionLost = vi.fn();
      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400));
      const {component, target} = mountUpload({uploadFile, onConnectionLost});

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      expect(onConnectionLost).not.toHaveBeenCalled();

      void unmount(component);
    });

    it('stays until another file is chosen, and then gives way to the progress line', async () => {
      const uploadFile = vi.fn()
        .mockRejectedValueOnce(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400))
        .mockReturnValueOnce(new Promise<UploadResult>(() => undefined));
      const {component, target} = mountUpload({uploadFile});

      await choose(target, zip('first.zip'));
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(target.querySelector('[role="alert"]')?.textContent).toContain('first.zip');

      await choose(target, zip('second.zip'));
      flushSync();

      expect(target.querySelector('[role="alert"]')).toBeNull();
      expect(target.querySelector('.mndw-upload__status')?.textContent).toContain('second.zip');

      void unmount(component);
    });

    it('goes away from its own close button and gives focus to the page button', async () => {
      const anchor = document.createElement('button');

      document.body.appendChild(anchor);

      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400));
      const {component, target} = mountUpload({uploadFile, focusAnchor: () => anchor});

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      const close = target.querySelectorAll('mndw-button')[1] as HTMLElement;

      close.click();
      flushSync();

      expect(target.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(anchor);

      void unmount(component);
    });

    it('hands focus to the page button before its own button gives way to the progress line', async () => {
      const anchor = document.createElement('button');

      document.body.appendChild(anchor);

      const uploadFile = vi.fn()
        .mockRejectedValueOnce(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400))
        .mockReturnValueOnce(new Promise<UploadResult>(() => undefined));
      const {component, target} = mountUpload({uploadFile, focusAnchor: () => anchor});

      await choose(target, zip('first.zip'));
      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('mndw-button')));

      await choose(target, zip('second.zip'));
      await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));

      expect(document.activeElement).toBe(anchor);

      void unmount(component);
    });

    it('opens the file dialog again from its button', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400));
      const {component, target} = mountUpload({uploadFile});
      const click = vi.spyOn(inputOf(target), 'click');

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      (target.querySelector('mndw-button') as HTMLElement).click();

      expect(click).toHaveBeenCalledOnce();

      void unmount(component);
    });

    it('moves focus to its button when focus was left on the page button', async () => {
      // The page's own button is a custom button: its focus sits in its shadow root.
      const anchor = document.createElement('mndw-button');

      document.body.appendChild(anchor);
      anchor.focus();

      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400));
      const {component, target} = mountUpload({uploadFile, focusAnchor: () => anchor});

      await choose(target, zip());
      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('mndw-button')));

      void unmount(component);
    });

    it('keeps the page busy when its line is closed while an install from outside runs', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400));
      const onBusyChange = vi.fn();
      const {component, target} = mountUpload({uploadFile, onBusyChange});
      const instance = component as unknown as {
        install: (start: () => Promise<UploadResult>) => Promise<unknown>;
        isBusy: () => boolean;
      };

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      const running = instance.install(() => new Promise<UploadResult>(() => undefined));

      flushSync();

      (target.querySelectorAll('mndw-button')[1] as HTMLElement).click();
      flushSync();

      expect(target.querySelector('[role="alert"]')).toBeNull();
      expect(onBusyChange).toHaveBeenLastCalledWith(true);
      expect(instance.isBusy()).toBe(true);

      void running;
      void unmount(component);
    });

    it('draws the alert again, and puts focus on its button again, when the same refusal comes twice', async () => {
      const anchor = document.createElement('button');

      document.body.appendChild(anchor);

      const {component, target} = mountUpload({focusAnchor: () => anchor});
      const empty = new File([], 'empty.zip', {type: 'application/zip'});

      await choose(target, empty);
      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('mndw-button')));

      const first = target.querySelector('[role="alert"]');

      await choose(target, empty);
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBe(first));

      expect(first?.isConnected).toBe(false);
      expect(target.querySelector('[role="alert"]')?.textContent).toBe(first?.textContent);
      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('mndw-button')));

      void unmount(component);
    });

    it('draws the alert again for another file with the same reason', async () => {
      const {component, target} = mountUpload();

      await choose(target, new File([], 'one.zip', {type: 'application/zip'}));
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      const first = target.querySelector('[role="alert"]');

      await choose(target, new File([], 'two.zip', {type: 'application/zip'}));
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('two.zip'));

      expect(target.querySelector('[role="alert"]')).not.toBe(first);

      void unmount(component);
    });

    it('puts the file name in its own isolated run, so a direction character cannot turn the sentence', async () => {
      const {component, target} = mountUpload();
      const name = 'my\u202Epiz.exe';

      await choose(target, new File(['plugin'], name));
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      const run = target.querySelector('[role="alert"] bdi');

      expect(run?.textContent).toBe(name);
      expect(target.querySelector('[role="alert"]')?.textContent?.startsWith(`${name}: `)).toBe(true);

      void unmount(component);
    });

    it('puts the file name of the progress line in an isolated run too', async () => {
      const uploadFile = vi.fn().mockReturnValue(new Promise<UploadResult>(() => undefined));
      const {component, target} = mountUpload({uploadFile});
      const name = 'my\u202Epiz.zip';

      await choose(target, new File(['plugin'], name));
      await vi.waitFor(() => expect(target.querySelector('.mndw-upload__status bdi')?.textContent).toBe(name));

      void unmount(component);
    });

    it('names the file once when the archive is for another target', async () => {
      const {component, target} = mountUpload({backendTarget: 'mipsel'});

      await choose(target, new File(['plugin'], 'sample-plugin-mips.zip', {type: 'application/zip'}));
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      const text = target.querySelector('[role="alert"]')?.textContent ?? '';

      expect(text.split('sample-plugin-mips.zip')).toHaveLength(2);
      expect(text).toContain('The archive is for mips, but this device is mipsel. Choose the matching archive.');

      void unmount(component);
    });

    it('turns its button off when the page says an install from outside runs', async () => {
      const {component, target} = mountUpload();

      await choose(target, new File([], 'empty.zip'));
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      expect((target.querySelector('mndw-button') as HTMLElement & {disabled: boolean}).disabled).toBe(false);

      void unmount(component);

      const off = mountUpload({chooseDisabled: true});

      await choose(off.target, new File([], 'empty.zip'));
      await vi.waitFor(() => expect(off.target.querySelector('[role="alert"]')).not.toBeNull());

      expect((off.target.querySelector('mndw-button') as HTMLElement & {disabled: boolean}).disabled).toBe(true);

      void unmount(off.component);
    });

    it('keeps the line of a refused file while an install from outside runs', async () => {
      const uploadFile = vi.fn().mockRejectedValue(new MgmtError('bad archive', 'INVALID_ZIP', undefined, 400));
      const {component, target} = mountUpload({uploadFile});

      await choose(target, zip());
      await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).not.toBeNull());

      const running = (component as unknown as {install: (start: () => Promise<UploadResult>) => Promise<unknown>})
        .install(() => new Promise<UploadResult>(() => undefined));

      flushSync();

      expect(target.querySelector('[role="alert"]')?.textContent).toContain('my-widget.zip');

      void running;
      void unmount(component);
    });
  });

  it('gives focus back to the page button when the approval dialog closes with focus on the page body', async () => {
    const anchor = document.createElement('button');

    document.body.appendChild(anchor);

    const openApproval = vi.fn().mockResolvedValue('deny');
    const uploadFile = vi.fn().mockResolvedValue({status: 'pending', entry} satisfies UploadResult);
    const {component, target} = mountUpload({
      uploadFile,
      openApproval,
      onDeny: vi.fn().mockResolvedValue(true),
      focusAnchor: () => anchor,
    });

    await choose(target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));
    await vi.waitFor(() => expect(openApproval).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(document.activeElement).toBe(anchor));

    void unmount(component);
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

      await choose(mounted.target, new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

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
  it('leaves its lines to the page grid, so an empty one adds no gap, and wraps a long file name in the line and the error', () => {
    expect(uploadSource).toMatch(/\.mndw-upload\s*\{[^}]*display:\s*contents;/u);
    expect(uploadSource).not.toMatch(/\.mndw-upload\s*\{[^}]*(?:display:\s*grid|\bgap:)/u);
    expect(uploadLineSource).toMatch(/\.mndw-upload__status\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    expect(uploadLineSource).toMatch(/\.mndw-upload__spinner::part\(label\)\s*\{\s*display:\s*none;\s*\}/u);
    expect(uploadLineSource).toMatch(/\.mndw-upload__error > span\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
  });
});
