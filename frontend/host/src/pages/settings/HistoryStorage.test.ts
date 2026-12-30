// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import {createHostServicesContext} from '../../host-services-context.js';
import type {PluginListEntry} from '../../runtime/plugin-types.js';
import {applyPluginListSnapshot} from '../../runtime/plugin-load-state.svelte.js';
import type {HistoryStorageStatus} from '../../services/history-storage-schema.js';
import {MgmtError} from '../../services/mgmt-client.js';
import {createTestLocaleController} from '../../testing/test-locale.js';
import HistoryStorage from './HistoryStorage.svelte';

const mocks = vi.hoisted(() => ({confirm: vi.fn<(host: unknown, options: unknown) => Promise<boolean>>(),
  listUnloaded: false})
);

vi.mock('../../services/overlay/host-overlay.js', () => ({confirmHost: mocks.confirm}));
vi.mock('../../runtime/plugin-load-state.svelte.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtime/plugin-load-state.svelte.js')>();

  return {...actual, getPluginListSnapshot: () => (mocks.listUnloaded ? null : actual.getPluginListSnapshot())};
});

const MB = 1024 * 1024;
const {services: localeServices, setLocale} = createTestLocaleController();

const getHistoryStorage = vi.fn<() => Promise<HistoryStorageStatus>>();
const setHistoryLimit = vi.fn<(limitBytes: number) => Promise<void>>();
const deletePluginHistory = vi.fn<(pluginId: string) => Promise<{historyKept: boolean}>>();

let target: HTMLElement;
let component: ReturnType<typeof mount> | undefined;

function status(over: Partial<HistoryStorageStatus> = {}): HistoryStorageStatus {
  return {limitBytes: 16 * MB, usedBytes: 3 * MB, down: false, full: false, plugins: [], ...over};
}

function installed(name: string, label: string): PluginListEntry {
  return {
    name,
    type: 'widget',
    version: '1.0.0',
    label,
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    backend: {routes: {}},
    size: {w: 4, h: 3},
  };
}

async function render(telemetryEnabled: boolean | 'unknown' = true): Promise<void> {
  const services = {...localeServices,
    mgmtClient: {...localeServices.mgmtClient, getHistoryStorage, setHistoryLimit, deletePluginHistory},
    hostOverlay: {} as never};

  target = document.createElement('div');

  document.body.appendChild(target);

  component = mount(
    HistoryStorage,
    {target, props: {telemetryEnabled: telemetryEnabled === 'unknown' ? undefined : telemetryEnabled},
      context: createHostServicesContext(services)},
  );

  flushSync();
  await vi.waitFor(() => expect(target.querySelector('[aria-busy="true"]')).toBeNull());
}

type LimitSelect = HTMLElement & {value: string; disabled: boolean};

const limitSelect = (): LimitSelect => {
  const select = target.querySelector<LimitSelect>('mndw-field mndw-select');

  if (select === null) {
    throw new Error('limit select not rendered');
  }

  return select;
};

function choose(megabytes: number): void {
  const select = limitSelect();

  select.value = String(megabytes);

  select.dispatchEvent(new Event('change', {bubbles: true}));
  flushSync();
}

const shownLimit = (): string => limitSelect().value;
const sizesOffered = (): string[] =>
  [...target.querySelectorAll('mndw-field mndw-option')].map((option) => (option.textContent ?? '').trim());
const noticeText = (): string =>
  (target.querySelector('mndw-status-notice')?.textContent ?? '').replace(/\s+/g, ' ').trim();
const noticeRetry = (): HTMLElement | null => target.querySelector<HTMLElement>('mndw-status-notice mndw-button');
const rowDelete = (): HTMLElement | null =>
  target.querySelector<HTMLElement>('.mndw-history-storage__plugin mndw-button');
const rowTexts = (): string[] =>
  [...target.querySelectorAll('.mndw-history-storage__plugin')].map((row) =>
    (row.textContent ?? '').replace(/\s+/g, ' ').trim()
  );

beforeAll(() => {
  defineMndwUi();
});

beforeEach(() => {
  getHistoryStorage.mockReset().mockResolvedValue(status());
  setHistoryLimit.mockReset().mockResolvedValue(undefined);
  deletePluginHistory.mockReset().mockResolvedValue({historyKept: false});
  mocks.confirm.mockReset().mockResolvedValue(true);

  mocks.listUnloaded = false;

  applyPluginListSnapshot([]);
});

afterEach(async () => {
  if (component !== undefined) {
    await unmount(component);

    component = undefined;
  }

  document.body.innerHTML = '';

  await setLocale('en');
});

describe('HistoryStorage', () => {
  it('shows what is used of the limit, and a row per plugin, the biggest first', async () => {
    applyPluginListSnapshot([installed('ping', 'Ping'), installed('traffic', 'Traffic')]);
    getHistoryStorage.mockResolvedValue(status({
      plugins: [{pluginId: 'ping', usedBytes: 512 * 1024}, {pluginId: 'traffic', usedBytes: 2 * MB}],
    }));

    await render();

    expect(target.querySelector('.mndw-history-storage__usage')?.textContent?.trim()).toBe('3 of 16 MB used');
    expect(rowTexts()).toEqual(['Traffic 2 MB', 'Ping 512 kB']);
    expect(target.querySelector('.mndw-history-storage__empty')).toBeNull();
  });

  it('keeps the history of a removed plugin under its id, marked removed, with a Delete button', async () => {
    applyPluginListSnapshot([installed('ping', 'Ping')]);
    getHistoryStorage.mockResolvedValue(status({
      plugins: [{pluginId: 'gone', usedBytes: 1024 * 1024}, {pluginId: 'ping', usedBytes: 0}],
    }));

    await render();

    expect(rowTexts()).toEqual(['gone Plugin removed 1 MB Delete', 'Ping 0 kB']);
    expect(target.querySelectorAll('.mndw-history-storage__plugin mndw-button')).toHaveLength(1);
  });

  it('keeps the column of the Delete buttons only while a removed plugin is listed', async () => {
    applyPluginListSnapshot([installed('ping', 'Ping')]);
    getHistoryStorage.mockResolvedValue(status({plugins: [{pluginId: 'ping', usedBytes: MB}]}));

    await render();

    const list = (): Element | null => target.querySelector('.mndw-history-storage__plugins');

    expect(list()?.className).not.toContain('--actions');

    await unmount(component as ReturnType<typeof mount>);

    component = undefined;

    document.body.innerHTML = '';

    getHistoryStorage.mockResolvedValue(
      status({plugins: [{pluginId: 'ping', usedBytes: MB}, {pluginId: 'gone', usedBytes: MB}]}),
    );

    await render();

    expect(list()?.className).toContain('--actions');
  });

  it('hides a removed plugin that left no bytes', async () => {
    applyPluginListSnapshot([installed('ping', 'Ping')]);
    getHistoryStorage.mockResolvedValue(status({usedBytes: 0, plugins: [{pluginId: 'gone', usedBytes: 0}]}));

    await render();

    expect(rowTexts()).toEqual([]);
    expect(target.querySelector('.mndw-history-storage__empty')).not.toBeNull();
  });

  it('calls no plugin removed before the plugin list is loaded', async () => {
    mocks.listUnloaded = true;

    getHistoryStorage.mockResolvedValue(status({plugins: [{pluginId: 'ping', usedBytes: MB}]}));

    await render();

    expect(rowTexts()).toEqual(['ping 1 MB']);
  });

  it('says no plugin keeps history only when nothing is used', async () => {
    getHistoryStorage.mockResolvedValue(status({usedBytes: 0}));

    await render();

    expect(target.querySelector('.mndw-history-storage__empty')?.textContent).toBe('No plugin keeps history yet.');

    getHistoryStorage.mockResolvedValue(status({usedBytes: 2 * MB}));

    await unmount(component as ReturnType<typeof mount>);

    component = undefined;

    document.body.innerHTML = '';

    await render();

    expect(target.querySelector('.mndw-history-storage__empty')).toBeNull();
  });

  it('says history needs background telemetry only when telemetry is known to be off', async () => {
    await render(false);

    expect(target.textContent).toContain('History needs background telemetry.');

    await unmount(component as ReturnType<typeof mount>);

    component = undefined;

    document.body.innerHTML = '';

    await render('unknown');

    expect(target.textContent).not.toContain('History needs background telemetry.');
  });

  it('says the store is not available when it cannot be read, and reads it again on Retry', async () => {
    getHistoryStorage.mockRejectedValueOnce(new MgmtError('unavailable', 'BACKEND_UNAVAILABLE', undefined, 503));

    await render();

    expect(noticeText()).toContain('History storage is not available right now.');
    expect(target.querySelector('mndw-select')).toBeNull();

    noticeRetry()?.click();

    await vi.waitFor(() => expect(target.querySelector('mndw-select')).not.toBeNull());
    expect(getHistoryStorage).toHaveBeenCalledTimes(2);
  });

  it('offers Retry when the store is down, and reads it again', async () => {
    getHistoryStorage.mockResolvedValueOnce(status({down: true}));

    await render();

    expect(noticeText()).toContain('History storage is not available right now.');

    noticeRetry()?.click();

    await vi.waitFor(() => expect(target.querySelector('mndw-status-notice')).toBeNull());
  });

  it('offers Retry when a later read fails, and keeps the numbers it had', async () => {
    await render();

    getHistoryStorage.mockRejectedValueOnce(new MgmtError('unavailable', 'BACKEND_UNAVAILABLE', undefined, 503));
    choose(64);

    await vi.waitFor(() => expect(noticeRetry()).not.toBeNull());
    expect(target.querySelector('.mndw-history-storage__usage')?.textContent?.trim()).toBe('3 of 64 MB used');
    expect(shownLimit()).toBe('64');
  });

  it('warns when the history is full', async () => {
    getHistoryStorage.mockResolvedValue(status({full: true}));

    await render();

    expect(noticeText()).toContain('History is full: new records are not saved.');
  });

  it('says the store is not available while it is down, even if it was full before', async () => {
    getHistoryStorage.mockResolvedValue(status({down: true, full: true}));

    await render();

    expect(noticeText()).toContain('History storage is not available right now.');
    expect(target.textContent).not.toContain('History is full');
  });

  it('offers the seven sizes and shows the one the device holds', async () => {
    await render();

    expect(sizesOffered()).toEqual(['4 MB', '8 MB', '16 MB', '32 MB', '64 MB', '128 MB', '256 MB']);
    expect(shownLimit()).toBe('16');
  });

  it('lists a limit the device holds that is not one of the sizes, as one more entry', async () => {
    getHistoryStorage.mockResolvedValue(status({limitBytes: 24 * MB}));

    await render();

    expect(sizesOffered()).toEqual(['4 MB', '8 MB', '16 MB', '24 MB', '32 MB', '64 MB', '128 MB', '256 MB']);
    expect(shownLimit()).toBe('24');
  });

  it('saves a higher limit at once, in bytes, and shows the limit the device now holds', async () => {
    await render();

    getHistoryStorage.mockResolvedValue(status({limitBytes: 64 * MB}));
    choose(64);

    await vi.waitFor(() => expect(setHistoryLimit).toHaveBeenCalledWith(64 * MB));
    await vi.waitFor(() =>
      expect(target.querySelector('.mndw-history-storage__usage')?.textContent?.trim()).toBe('3 of 64 MB used')
    );
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(shownLimit()).toBe('64');
  });

  it('saves a lower limit that still holds what is used without a question', async () => {
    await render();

    choose(4);

    await vi.waitFor(() => expect(setHistoryLimit).toHaveBeenCalledWith(4 * MB));
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('asks before a limit below the used space, and saves it once confirmed', async () => {
    getHistoryStorage.mockResolvedValue(status({usedBytes: 6 * MB}));

    await render();

    choose(4);

    await vi.waitFor(() => expect(setHistoryLimit).toHaveBeenCalledWith(4 * MB));
    expect(mocks.confirm.mock.calls[0]?.[1]).toMatchObject({
      title: 'Lower the limit to 4 MB?',
      message: 'Part of the history will be deleted now, old detailed records first. This cannot be undone.',
      confirmLabel: 'Lower the limit',
      danger: true,
    });
  });

  it('sends nothing after Cancel, and the select goes back to the limit the device holds', async () => {
    getHistoryStorage.mockResolvedValue(status({usedBytes: 6 * MB}));
    mocks.confirm.mockResolvedValue(false);

    await render();

    choose(4);

    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    await vi.waitFor(() => expect(shownLimit()).toBe('16'));
    expect(setHistoryLimit).not.toHaveBeenCalled();
    expect(target.querySelector('mndw-status-notice')).toBeNull();
  });

  it('judges the question by the used space read again, not by the one the page showed', async () => {
    await render();

    getHistoryStorage.mockResolvedValue(status({usedBytes: 6 * MB}));
    choose(4);

    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(target.querySelector('.mndw-history-storage__usage')?.textContent?.trim()).toBe('6 of 16 MB used');
  });

  it('saves nothing when the used space cannot be read before the question, and says so', async () => {
    await render();

    getHistoryStorage.mockRejectedValueOnce(new Error('offline'));
    choose(4);

    await vi.waitFor(() => expect(noticeText()).toContain('Could not save the history size limit.'));
    expect(setHistoryLimit).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(shownLimit()).toBe('16');
  });

  it('goes back to the limit the device holds after a save that failed, and says why', async () => {
    await render();

    setHistoryLimit.mockRejectedValueOnce(new MgmtError('unavailable', 'BACKEND_UNAVAILABLE', undefined, 503));
    choose(64);

    await vi.waitFor(() => expect(noticeText()).toContain('History storage is not available right now.'));
    expect(shownLimit()).toBe('16');

    setHistoryLimit.mockRejectedValueOnce(new MgmtError('boom', 'INTERNAL', undefined, 500));
    choose(32);

    await vi.waitFor(() => expect(noticeText()).toContain('Could not save the history size limit.'));
    expect(shownLimit()).toBe('16');
  });

  it('clears the save error at the next choice', async () => {
    await render();

    setHistoryLimit.mockRejectedValueOnce(new MgmtError('boom', 'INTERNAL', undefined, 500));
    choose(64);

    await vi.waitFor(() => expect(noticeText()).toContain('Could not save'));

    choose(32);

    await vi.waitFor(() => expect(setHistoryLimit).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(target.querySelector('mndw-status-notice')).toBeNull());
  });

  it('keeps the select usable while saving, marked busy, and gives it no label of its own', async () => {
    await render();

    let finish: () => void = () => undefined;

    setHistoryLimit.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    choose(64);

    await vi.waitFor(() => expect(limitSelect().getAttribute('aria-busy')).toBe('true'));
    expect(limitSelect().disabled).toBe(false);
    expect(limitSelect().hasAttribute('aria-label')).toBe(false);

    finish();
  });

  it('asks before it deletes the history of a removed plugin, and deletes nothing when declined', async () => {
    getHistoryStorage.mockResolvedValue(status({plugins: [{pluginId: 'gone', usedBytes: MB}]}));
    mocks.confirm.mockResolvedValue(false);

    await render();

    rowDelete()?.click();

    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.confirm.mock.calls[0]?.[1]).toMatchObject({
      title: 'Delete the history of gone? This cannot be undone.',
      danger: true,
    });
    expect(deletePluginHistory).not.toHaveBeenCalled();
  });

  it('deletes it once confirmed, reads the status again and puts the focus on the field', async () => {
    getHistoryStorage
      .mockResolvedValueOnce(status({plugins: [{pluginId: 'gone', usedBytes: MB}]}))
      .mockResolvedValue(status({usedBytes: 0}));

    await render();

    const field = target.querySelector<HTMLElement>('mndw-select');
    const focus = vi.spyOn(field as HTMLElement, 'focus');

    rowDelete()?.click();

    await vi.waitFor(() => expect(deletePluginHistory).toHaveBeenCalledWith('gone'));
    await vi.waitFor(() => expect(rowTexts()).toEqual([]));
    expect(focus).toHaveBeenCalled();
    expect(target.querySelector('mndw-status-notice')).toBeNull();
  });

  it('says so when the history is not gone at once, until the next delete', async () => {
    getHistoryStorage.mockResolvedValue(status({plugins: [{pluginId: 'gone', usedBytes: MB}]}));
    deletePluginHistory.mockResolvedValueOnce({historyKept: true});

    await render();

    rowDelete()?.click();

    await vi.waitFor(() => expect(noticeText()).toBe('The history of gone will be deleted soon.'));

    deletePluginHistory.mockResolvedValueOnce({historyKept: false});
    rowDelete()?.click();

    await vi.waitFor(() => expect(deletePluginHistory).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(target.querySelector('mndw-status-notice')).toBeNull());

    deletePluginHistory.mockResolvedValueOnce({historyKept: true});
    rowDelete()?.click();

    await vi.waitFor(() => expect(noticeText()).toContain('will be deleted soon'));

    // A delete that fails must not bring the note of the one before back once its own message is gone.
    deletePluginHistory.mockRejectedValueOnce(new Error('boom'));
    rowDelete()?.click();

    await vi.waitFor(() => expect(noticeText()).toBe('Could not delete the history of gone.'));
    choose(32);

    await vi.waitFor(() => expect(setHistoryLimit).toHaveBeenCalled());
    await vi.waitFor(() => expect(target.querySelector('mndw-status-notice')).toBeNull());
  });

  it('says when the history could not be deleted', async () => {
    getHistoryStorage.mockResolvedValue(status({plugins: [{pluginId: 'gone', usedBytes: MB}]}));
    deletePluginHistory.mockRejectedValueOnce(new MgmtError('conflict', 'CONFLICT', undefined, 409));

    await render();

    rowDelete()?.click();

    await vi.waitFor(() => expect(noticeText()).toBe('Could not delete the history of gone.'));
  });

  it('reads in Russian', async () => {
    await setLocale('ru');

    applyPluginListSnapshot([installed('ping', 'Ping')]);
    getHistoryStorage.mockResolvedValue(status({plugins: [{pluginId: 'ping', usedBytes: 2 * MB}]}));

    await render();

    expect(target.querySelector('.mndw-history-storage__usage')?.textContent?.trim()).toBe('Занято 3 из 16 МБ');
    expect(rowTexts()[0]).toContain('2 МБ');
  });
});
