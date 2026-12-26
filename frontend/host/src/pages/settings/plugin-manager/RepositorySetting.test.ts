// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {defineMndwUi} from '@mndw/ui';
import {type Mock, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import {MgmtError} from '../../../services/mgmt-client.js';
import {type RepositoryStatus, decodeRepositoryStatus} from '../../../services/repository-schema.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import RepositorySetting from './RepositorySetting.svelte';

const {context, setLocale} = createTestLocaleController();
const readStatus = (name: string): RepositoryStatus => {
  return decodeRepositoryStatus(
    JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt', name), 'utf8')),
  );
};
const defaultStatus = readStatus('repository-status.json');
const customStatus: RepositoryStatus = {...readStatus('repository-status-never.json')};
const KEY = 'RWR68sNdr70Wum0IZKhveb+62dcLXhqS2YTb5mLIG+/R+KFH7IZaatPf';

type Settings = {address: string; publicKey?: string} | {useDefault: true};

interface Mounted {
  component: ReturnType<typeof mount>;
  target: HTMLElement;
  getRepository: Mock<() => Promise<RepositoryStatus>>;
  setRepositorySettings: Mock<(settings: Settings) => Promise<RepositoryStatus>>;
  onSaved: Mock<() => void>;
}

async function mountSetting(initial: RepositoryStatus = customStatus): Promise<Mounted> {
  const getRepository = vi.fn(() => Promise.resolve(initial));
  const setRepositorySettings = vi.fn((_settings: Settings) => Promise.resolve(defaultStatus));
  const onSaved = vi.fn();
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(
    RepositorySetting,
    {target, context, props: {client: {getRepository, setRepositorySettings}, onSaved}},
  );

  await vi.waitFor(() => expect(target.querySelector('.mndw-repository-setting__form')).not.toBeNull());

  return {component, target, getRepository, setRepositorySettings, onSaved};
}

const control = <T extends HTMLElement>(target: HTMLElement, selector: string): T => {
  const found = target.querySelector<T>(selector);

  if (found === null) {
    throw new Error(`no ${selector}`);
  }

  return found;
};

function type(target: HTMLElement, selector: string, value: string): void {
  const input = control<HTMLElement & {value: string}>(target, selector);

  input.value = value;

  input.dispatchEvent(new Event('input', {bubbles: true}));
  flushSync();
}

const fieldErrors = (target: HTMLElement): string[] => {
  return [...target.querySelectorAll<HTMLElement & {error: string}>('mndw-field')].map((field) => field.error);
};

const fieldHints = (target: HTMLElement): string[] => {
  return [...target.querySelectorAll<HTMLElement & {hint: string}>('mndw-field')].map((field) => field.hint);
};

const click = (target: HTMLElement, selector: string): void => {
  control(target, selector).click();
  flushSync();
};

describe('RepositorySetting', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows the active address and key id, and puts the address in the form but not the key', async () => {
    const {component, target} = await mountSetting(defaultStatus);

    expect(target.textContent).toContain('Default repository:');
    expect(target.textContent).toContain('https://plugins.example.org/');
    expect(target.textContent).toContain('Key id: 7af2c35dafbd16ba');
    expect(control<HTMLElement & {value: string}>(target, '.mndw-repository-setting__address-input').value).toBe(
      'https://plugins.example.org/',
    );
    expect(control<HTMLElement & {value: string}>(target, '.mndw-repository-setting__key-input').value).toBe('');

    void unmount(component);
  });

  it('shows an address-only setting with an empty key field and no errors', async () => {
    const {component, target} = await mountSetting(readStatus('repository-status-never.json'));

    expect(control<HTMLElement & {value: string}>(target, '.mndw-repository-setting__address-input').value).toBe(
      'https://mirror.example.org/plugins/',
    );
    expect(control<HTMLElement & {value: string}>(target, '.mndw-repository-setting__key-input').value).toBe('');
    expect(fieldErrors(target)).toEqual(['', '']);

    void unmount(component);
  });

  it('turns "Back to default" off while the default is active, and on for another repository', async () => {
    const onDefault = await mountSetting(defaultStatus);

    expect(control<HTMLElement & {disabled: boolean}>(onDefault.target, '.mndw-repository-setting__default').disabled)
      .toBe(true);
    void unmount(onDefault.component);

    const custom = await mountSetting(customStatus);

    expect(control<HTMLElement & {disabled: boolean}>(custom.target, '.mndw-repository-setting__default').disabled)
      .toBe(false);
    void unmount(custom.component);
  });

  it('goes back to the default with a request that carries nothing else', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting(customStatus);

    click(target, '.mndw-repository-setting__default');
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());

    expect(setRepositorySettings).toHaveBeenCalledExactlyOnceWith({useDefault: true});
    // The answer is the new status: the default is active now, so the button is off again.
    expect(control<HTMLElement & {disabled: boolean}>(target, '.mndw-repository-setting__default').disabled).toBe(true);

    void unmount(component);
  });

  it('sends the address and the key line, and tells the caller once', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();

    type(target, '.mndw-repository-setting__address-input', '  https://mirror.example.org/plugins/  ');
    type(target, '.mndw-repository-setting__key-input', KEY);
    click(target, '.mndw-repository-setting__save');
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());

    expect(setRepositorySettings).toHaveBeenCalledExactlyOnceWith({
      address: 'https://mirror.example.org/plugins/',
      publicKey: KEY,
    });
    expect(target.querySelector('.mndw-repository-setting__saved')?.textContent).toContain('Repository saved.');
    // The key is not sent back by the daemon, so the field is empty again.
    expect(control<HTMLElement & {value: string}>(target, '.mndw-repository-setting__key-input').value).toBe('');

    void unmount(component);
  });

  it('takes the key from the text of the .pub file, comment line and key line', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();

    type(target, '.mndw-repository-setting__key-input', `untrusted comment: public key 7af2c35dafbd16ba\n${KEY}\n`);
    click(target, '.mndw-repository-setting__save');
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());

    expect(setRepositorySettings.mock.calls[0]?.[0]).toEqual({address: 'https://mirror.example.org/plugins/',
      publicKey: KEY});

    void unmount(component);
  });

  it('splits the device line from keygen into the address and the key, and the line wins over the address field', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();

    type(target, '.mndw-repository-setting__address-input', 'https://typed.example.org/');
    type(target, '.mndw-repository-setting__key-input', `https://example.org/repo/#ed25519:${KEY}\n`);
    click(target, '.mndw-repository-setting__save');
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());

    expect(setRepositorySettings).toHaveBeenCalledExactlyOnceWith({address: 'https://example.org/repo/',
      publicKey: KEY});

    void unmount(component);
  });

  it('takes the key part from keygen alone and keeps the address field', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();

    type(target, '.mndw-repository-setting__address-input', 'https://typed.example.org/');
    type(target, '.mndw-repository-setting__key-input', `#ed25519:${KEY}\n`);
    click(target, '.mndw-repository-setting__save');
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());

    expect(setRepositorySettings).toHaveBeenCalledExactlyOnceWith({address: 'https://typed.example.org/',
      publicKey: KEY});

    void unmount(component);
  });

  it('tells the caller about a save that ends after the form is gone, and touches nothing of the gone form', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();
    let finish: (status: RepositoryStatus) => void = () => undefined;

    setRepositorySettings.mockReturnValue(new Promise((resolveSave) => (finish = resolveSave)));
    type(target, '.mndw-repository-setting__key-input', KEY);
    click(target, '.mndw-repository-setting__save');
    void unmount(component);
    finish(defaultStatus);

    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  });

  it('is busy while saving, and a second press sends nothing', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();
    let finish: (status: RepositoryStatus) => void = () => undefined;

    setRepositorySettings.mockReturnValue(new Promise((resolveSave) => (finish = resolveSave)));
    type(target, '.mndw-repository-setting__key-input', KEY);
    click(target, '.mndw-repository-setting__save');
    click(target, '.mndw-repository-setting__save');
    target.querySelector('form')?.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    flushSync();

    const save = control<HTMLElement & {disabled: boolean}>(target, '.mndw-repository-setting__save');

    expect(setRepositorySettings).toHaveBeenCalledOnce();
    expect(save.disabled).toBe(true);
    expect(save.getAttribute('aria-busy')).toBe('true');
    expect(save.textContent).toContain('Saving…');
    expect(target.querySelector('form')?.getAttribute('aria-busy')).toBe('true');
    expect(control<HTMLElement & {disabled: boolean}>(target, '.mndw-repository-setting__default').disabled).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();

    finish(defaultStatus);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(save.disabled).toBe(false);
    expect(setRepositorySettings).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it.each(
    [
      ['address', ['This address is not valid.', '']],
      ['publicKey', ['', 'This is not a valid public key.']],
    ] as const,
  )('shows a BAD_REQUEST for %s at that field only', async (detail, expected) => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();

    setRepositorySettings.mockRejectedValue(new MgmtError('bad', 'BAD_REQUEST', detail, 400));
    type(target, '.mndw-repository-setting__key-input', KEY);
    click(target, '.mndw-repository-setting__save');
    await vi.waitFor(() => expect(fieldErrors(target).join('')).not.toBe(''));

    expect(fieldErrors(target)).toEqual(expected);
    expect(target.querySelector('.mndw-repository-setting [role="alert"].mndw-alert')).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
    expect(control<HTMLElement & {disabled: boolean}>(target, '.mndw-repository-setting__save').disabled).toBe(false);

    void unmount(component);
  });

  it('shows any other failure as one alert, and keeps what was typed', async () => {
    const {component, target, setRepositorySettings} = await mountSetting();

    setRepositorySettings.mockRejectedValue(new MgmtError('x', 'INTERNAL', undefined, 500));
    type(target, '.mndw-repository-setting__key-input', KEY);
    click(target, '.mndw-repository-setting__save');
    await vi.waitFor(() => expect(target.querySelector('.mndw-alert--danger')).not.toBeNull());

    expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('Could not save the repository:');
    expect(fieldErrors(target)).toEqual(['', '']);
    expect(control<HTMLElement & {value: string}>(target, '.mndw-repository-setting__key-input').value).toBe(KEY);

    void unmount(component);
  });

  it('saves an address alone when the key field is empty, without a publicKey field', async () => {
    const {component, target, setRepositorySettings, onSaved} = await mountSetting();

    click(target, '.mndw-repository-setting__save');
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());

    const request = setRepositorySettings.mock.calls[0]?.[0];

    expect(request).toEqual({address: 'https://mirror.example.org/plugins/'});
    expect(request).not.toHaveProperty('publicKey');
    expect(fieldErrors(target)).toEqual(['', '']);
    expect(target.querySelector('.mndw-repository-setting__saved')?.textContent).toContain('Repository saved.');

    void unmount(component);
  });

  it('refuses a bad non-empty key at its field without sending anything', async () => {
    const {component, target, setRepositorySettings} = await mountSetting();

    type(target, '.mndw-repository-setting__key-input', 'not-a-public-key');
    click(target, '.mndw-repository-setting__save');

    expect(setRepositorySettings).not.toHaveBeenCalled();
    expect(fieldErrors(target)).toEqual(['', 'This is not a valid public key.']);

    void unmount(component);
  });

  it('shows the new key hint in English and Russian', async () => {
    const enHint =
      'Optional. Leave it empty for a mirror of the main repository: its key is used. Otherwise paste the key line, the whole .pub file, or the device line from mndw repo keygen.';
    const ruHint =
      'Необязательно. Для зеркала основного репозитория оставьте поле пустым: будет использован его ключ. Иначе вставьте строку ключа, весь файл .pub или строку для устройства из mndw repo keygen.';

    expect(enCatalog.settings['plugin-manager'].catalog.setting['key-hint']).toBe(enHint);
    expect(ruCatalog.settings['plugin-manager'].catalog.setting['key-hint']).toBe(ruHint);

    try {
      await setLocale('en');

      const en = await mountSetting();

      expect(fieldHints(en.target)[1]).toBe(enHint);
      void unmount(en.component);

      await setLocale('ru');

      const ru = await mountSetting();

      expect(fieldHints(ru.target)[1]).toBe(ruHint);
      void unmount(ru.component);
    } finally {
      await setLocale('en');
    }
  });

  it('offers Retry when the setting cannot be read', async () => {
    const getRepository = vi.fn()
      .mockRejectedValueOnce(new MgmtError('x', 'INTERNAL', undefined, 500))
      .mockResolvedValue(customStatus);
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(
      RepositorySetting,
      {
        target,
        context,
        props: {client: {getRepository, setRepositorySettings: vi.fn()}, onSaved: vi.fn()},
      },
    );

    await vi.waitFor(() => expect(target.querySelector('.mndw-alert--danger')).not.toBeNull());
    expect(target.querySelector('form')).toBeNull();

    target.querySelector<HTMLElement>('.mndw-alert--danger mndw-button')?.click();
    await vi.waitFor(() => expect(target.querySelector('form')).not.toBeNull());

    void unmount(component);
  });
});
