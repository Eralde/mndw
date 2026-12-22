// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import titleCases from '../../../runtime/fixtures/mgmt/menu-title-cases.json';
import {CURATED_MENU_ICONS} from '../../../layout/menu/menu-icons.js';
import GroupDialog from './GroupDialog.svelte';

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

let component: ReturnType<typeof mount> | undefined;

function open(props: {title?: string; icon?: string} = {}) {
  const close = vi.fn();
  const target = document.createElement('div');

  document.body.appendChild(target);

  component = mount(GroupDialog, {target, props: {title: props.title ?? '', icon: props.icon, close}});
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

  return {close, input, field, picker, save: buttons[1], cancel: buttons[0]};
}

beforeAll(() => {
  defineMndwUi();
});

afterEach(() => {
  if (component !== undefined) {
    void unmount(component);
  }

  component = undefined;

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
  });
});
