// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import titleCases from '../../../runtime/fixtures/mgmt/menu-title-cases.json';
import GroupDialog from './GroupDialog.svelte';

interface TitleCase {
  name: string;
  raw: string;
  valid: boolean;
  problem: string;
}

type Field = HTMLElement & {value: string; error: string};

const MESSAGES: Record<string, string> = {
  'empty': 'Enter a title.',
  'too-long': 'The title is too long: up to 40 characters.',
  'control-characters': 'The title cannot contain line breaks or other control characters.',
  'malformed': 'The title has a broken character. Type it again.',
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

  return {close, input, field, save: buttons[1], cancel: buttons[0]};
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
});
