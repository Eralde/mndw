import {MndwCheckbox, MndwInput, defineMndwUi} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import {compile} from 'svelte/compiler';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import ValueRoundTrip from './fixtures/ValueRoundTrip.svelte';

interface ValueRoundTripExports {
  updateTextFromParent(value: string): void;
  updateCheckedFromParent(value: boolean): void;
}

let mounted: ValueRoundTripExports | undefined;
let target: HTMLDivElement | undefined;

beforeEach(() => {
  defineMndwUi();
});

afterEach(async () => {
  if (mounted !== undefined) {
    await unmount(mounted);

    mounted = undefined;
  }

  target?.remove();

  target = undefined;
  document.body.innerHTML = '';
});

describe('Svelte custom element bindings', () => {
  // When Svelte accepts these bindings, update the docs recipe to use the compiler-supported form.
  it.each([
    '<script>let v = $state("");</script><mndw-input bind:value={v}></mndw-input>',
    '<script>let v = $state(false);</script><mndw-checkbox bind:checked={v}></mndw-checkbox>',
  ])('rejects two-way binding on a custom element', (source) => {
    expect(() => compile(source, {generate: 'client'})).toThrowError(/bind_invalid_target|can only be used with/);
  });

  it('round-trips value and checked state through delegated native events', async () => {
    let latestText = 'initial';
    let latestChecked = false;

    target = document.createElement('div');

    document.body.append(target);

    mounted = mount(
      ValueRoundTrip,
      {
        target,
        props: {
          text: latestText,
          checked: latestChecked,
          onTextChange: (value) => {
            latestText = value;
          },
          onCheckedChange: (value) => {
            latestChecked = value;
          },
        },
      },
    );

    flushSync();

    const input = target.querySelector<MndwInput>('mndw-input');
    const checkbox = target.querySelector<MndwCheckbox>('mndw-checkbox');

    if (input === null || checkbox === null) {
      throw new Error('missing value binding fixture elements');
    }

    await Promise.all([input.updateComplete, checkbox.updateComplete]);

    const inner = input.shadowRoot?.querySelector<HTMLInputElement>('input');

    if (inner === null || inner === undefined) {
      throw new Error('missing input shadow control');
    }

    inner.value = 'typed';

    inner.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    flushSync();

    expect(latestText).toBe('typed');

    checkbox.click();
    flushSync();

    expect(latestChecked).toBe(true);

    mounted.updateTextFromParent('parent update');
    mounted.updateCheckedFromParent(false);
    flushSync();

    expect(input.value).toBe('parent update');
    expect(checkbox.checked).toBe(false);
  });
});
