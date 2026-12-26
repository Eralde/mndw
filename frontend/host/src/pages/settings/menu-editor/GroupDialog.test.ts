// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import titleCases from '../../../runtime/fixtures/mgmt/menu-title-cases.json';
import type {UploadedMenuIcon} from '../../../layout/menu/menu-icon-library.js';
import {CURATED_MENU_ICONS} from '../../../layout/menu/menu-icons.js';
import GroupDialog from './GroupDialog.svelte';
import {type MenuKit, createMenuKit, pickIconFile} from './menu-editor-test-kit.js';

interface TitleCase {
  name: string;
  raw: string;
  valid: boolean;
  problem: string;
}

type Field = HTMLElement & {value: string; error: string};
type Group = HTMLElement & {value: string; updateComplete: Promise<boolean>};

const MESSAGES: Record<string, string> = {
  'empty': 'Enter a title.',
  'too-long': 'The title is too long: up to 40 characters.',
  'control-characters': 'The title cannot contain line breaks or other control characters.',
  'malformed': 'The title has a broken character. Type the title again.',
};

// The host trims what the user types, so an untrimmed title is saved without its edges; the shared corpus has no lone
// surrogate because JSON cannot carry one.
const CASES: TitleCase[] = [
  ...titleCases as TitleCase[],
  {name: 'a lone surrogate', raw: 'Net\uD800work', valid: false, problem: 'malformed'},
];

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0"/></svg>';

let component: ReturnType<typeof mount> | undefined;
let kit: MenuKit | undefined;

function open(props: {title?: string; icon?: string} = {}) {
  const close = vi.fn();
  const target = document.createElement('div');

  document.body.appendChild(target);

  kit ??= createMenuKit();
  component = mount(
    GroupDialog,
    {
      target,
      props: {title: props.title ?? '', icon: props.icon, close},
      context: kit.context(),
    },
  );

  flushSync();

  const input = target.querySelector<Field>('mndw-input');
  const field = target.querySelector<Field>('mndw-field');
  const buttons = [...target.querySelectorAll<HTMLElement>('mndw-button')];

  if (input === null || field === null) {
    throw new Error('the dialog has no field');
  }

  const picker = target.querySelector<Group>('mndw-radio-group');

  if (picker === null) {
    throw new Error('the dialog has no icon picker');
  }

  return {close, input, field, picker, target, save: buttons.at(-1), cancel: buttons.at(-2)};
}

/** The editor's menu store with this library loaded on the device and on the page. */
async function withLibrary(icons: UploadedMenuIcon[]): Promise<void> {
  kit = createMenuKit({icons});

  await kit.menu.loadIcons();
}

beforeAll(() => {
  defineMndwUi();
});

afterEach(() => {
  if (component !== undefined) {
    void unmount(component);
  }

  component = undefined;
  kit = undefined;

  document.body.innerHTML = '';
});

describe('GroupDialog', () => {
  it.each(CASES)('title case "$name": saves the trimmed title or shows the reason', ({raw, valid, problem}) => {
    const {close, input, field, save} = open({icon: 'wifi'});

    input.value = raw;

    input.dispatchEvent(new Event('input', {bubbles: true}));
    save?.click();
    flushSync();

    if (valid || problem === 'untrimmed') {
      expect(close).toHaveBeenCalledWith({title: raw.trim(), icon: 'wifi'});
      expect(field.error).toBe('');
    } else {
      expect(close).not.toHaveBeenCalled();
      expect(field.error).toBe(MESSAGES[problem]);
    }
  });

  it('starts from the title it is given, saves on Enter and returns nothing on Cancel', () => {
    const first = open({title: 'Network'});

    first.input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));

    expect(first.close).toHaveBeenCalledWith({title: 'Network', icon: undefined});

    const second = open({title: 'Network'});

    second.cancel?.click();

    expect(second.close).toHaveBeenCalledWith(undefined);
  });

  it('does not save on the Enter that confirms an IME candidate', () => {
    const {close, input} = open({title: 'Network'});

    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', isComposing: true, bubbles: true}));

    expect(close).not.toHaveBeenCalled();
  });

  describe('icon picker', () => {
    const choose = async (picker: Group, value: string): Promise<void> => {
      await picker.updateComplete;

      picker.querySelector<HTMLElement>(`mndw-radio[value="${value}"]`)?.click();
      flushSync();
    };

    it('offers "No icon" and every curated icon, and starts on the icon the group has', async () => {
      const {picker} = open({title: 'Network', icon: 'wifi'});

      await picker.updateComplete;

      const radios = [...picker.querySelectorAll('mndw-radio')];

      expect(radios).toHaveLength(CURATED_MENU_ICONS.length + 1);
      expect(radios[0].textContent?.trim()).toBe('No icon');
      expect(radios.slice(1).map((radio) => radio.getAttribute('value'))).toEqual([...CURATED_MENU_ICONS]);
      expect(
        radios.filter((radio) => radio.getAttribute('aria-checked') === 'true').map((radio) =>
          radio.textContent?.trim()
        ),
      ).toEqual(['Wi-Fi']);
      expect(picker.getAttribute('aria-label')).toBe('Icon');
    });

    it('starts on "No icon" for a group without one', async () => {
      const {picker} = open({title: 'Network'});

      await picker.updateComplete;

      expect(picker.querySelector('mndw-radio[aria-checked="true"]')?.getAttribute('value')).toBe(':none');
    });

    it('saves the chosen icon, and no icon after "No icon"', async () => {
      const {close, picker, save} = open({title: 'Network', icon: 'wifi'});

      await choose(picker, 'server');
      save?.click();

      expect(close).toHaveBeenLastCalledWith({title: 'Network', icon: 'server'});

      await choose(picker, ':none');
      save?.click();

      expect(close).toHaveBeenLastCalledWith({title: 'Network', icon: undefined});
    });

    it.each(['upload:0123456789ab', 'none'])(
      'keeps the icon "%s", which it does not list, when only the title changes and does not show it as "No icon"',
      async (icon) => {
        const {close, picker, save} = open({title: 'Network', icon});

        await picker.updateComplete;

        expect(picker.querySelector('mndw-radio[aria-checked="true"]')).toBeNull();

        save?.click();

        expect(close).toHaveBeenCalledWith({title: 'Network', icon});
      },
    );

    describe('with uploaded icons', () => {
      const ROUTER: UploadedMenuIcon = {id: '409e07ee29bf', name: 'router', svg: SVG};
      const NAS: UploadedMenuIcon = {id: '0123456789ab', name: '<b>nas</b>', svg: SVG};

      it('lists them by name between "No icon" and the set, the name as text', async () => {
        await withLibrary([ROUTER, NAS]);

        const {picker} = open({title: 'Network'});

        await picker.updateComplete;

        const radios = [...picker.querySelectorAll('mndw-radio')];

        expect(radios.slice(0, 4).map((radio) => radio.getAttribute('value'))).toEqual([
          ':none',
          'upload:409e07ee29bf',
          'upload:0123456789ab',
          CURATED_MENU_ICONS[0],
        ]);
        expect(radios[2].textContent?.trim()).toBe('<b>nas</b>');
        expect(radios[2].querySelector('b')).toBeNull();
        expect(radios[2].querySelector('.menu-icon')).not.toBeNull();
        expect([...picker.querySelectorAll('.icon-picker__heading')].map((heading) => heading.textContent)).toEqual([
          'Your icons',
          'Icon set',
        ]);
      });

      it('moves through the uploaded icons and on into the set with the arrow keys', async () => {
        await withLibrary([ROUTER]);

        const {close, picker, save} = open({title: 'Network'});

        await picker.updateComplete;

        const press = async (key: string): Promise<void> => {
          picker.querySelector('mndw-radio[aria-checked="true"]')?.dispatchEvent(
            new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}),
          );
          flushSync();
          await picker.updateComplete;
        };

        await press('ArrowDown');
        save?.click();

        expect(close).toHaveBeenLastCalledWith({title: 'Network', icon: 'upload:409e07ee29bf'});

        await press('ArrowDown');
        save?.click();

        expect(close).toHaveBeenLastCalledWith({title: 'Network', icon: CURATED_MENU_ICONS[0]});

        await press('ArrowUp');
        await press('ArrowUp');
        save?.click();

        expect(close).toHaveBeenLastCalledWith({title: 'Network', icon: undefined});
      });

      it('selects the icon "Upload…" added, and saves it with the group', async () => {
        await withLibrary([]);

        kit?.mgmtClient.uploadMenuIcon.mockResolvedValue({icon: ROUTER, created: true});

        const {close, target, save} = open({title: 'Network'});

        await pickIconFile(target, new File([SVG], 'router.svg', {type: 'image/svg+xml'}));

        expect(kit?.mgmtClient.uploadMenuIcon).toHaveBeenCalledWith('router', SVG);
        expect(target.querySelector('mndw-radio[aria-checked="true"]')?.getAttribute('value')).toBe(
          'upload:409e07ee29bf',
        );

        save?.click();

        expect(close).toHaveBeenCalledWith({title: 'Network', icon: 'upload:409e07ee29bf'});
      });
    });
  });
});
