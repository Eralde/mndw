import {CUSTOM_ELEMENTS_SCHEMA, Component, ViewEncapsulation} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {FormControl, ReactiveFormsModule} from '@angular/forms';
import {describe, expect, it} from 'vitest';
import {type MndwSelect} from '@mndw/ui';
import {MndwSelectValueAccessor} from './select-value-accessor.js';

@Component({
  selector: 'select-accessor-host',
  standalone: true,
  imports: [ReactiveFormsModule, MndwSelectValueAccessor],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <mndw-select id="regular" [formControl]="control">
      <mndw-option value="first">First</mndw-option>
      <mndw-option value="second">Second</mndw-option>
    </mndw-select>
    <mndw-select id="lazy" [formControl]="lazy">
      <mndw-option value="first">First</mndw-option>
      <mndw-option value="second">Second</mndw-option>
    </mndw-select>
    <button id="outside">Outside</button>
  `,
})
class SelectAccessorHost {
  public control = new FormControl('first');
  public lazy = new FormControl('first', {updateOn: 'blur'});
}

@Component({
  selector: 'default-select-accessor-host',
  standalone: true,
  imports: [ReactiveFormsModule, MndwSelectValueAccessor],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <mndw-select ngDefaultControl [formControl]="control">
      <mndw-option value="first">First</mndw-option>
      <mndw-option value="second">Second</mndw-option>
    </mndw-select>
    <button id="outside">Outside</button>
  `,
})
class DefaultSelectAccessorHost {
  public control = new FormControl('first', {updateOn: 'blur'});
}

@Component({
  selector: 'shadow-select-accessor-host',
  standalone: true,
  imports: [ReactiveFormsModule, MndwSelectValueAccessor],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  encapsulation: ViewEncapsulation.ShadowDom,
  template: `
    <mndw-select [formControl]="control">
      <mndw-option value="first">First</mndw-option>
      <mndw-option value="second">Second</mndw-option>
    </mndw-select>
    <button id="outside">Outside</button>
  `,
})
class ShadowSelectAccessorHost {
  public control = new FormControl('first');
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (!element) {
    throw new Error(`missing ${selector}`);
  }

  return element;
}

async function createHost(): Promise<{
  fixture: ReturnType<typeof TestBed.createComponent<SelectAccessorHost>>;
  select: MndwSelect;
  lazy: MndwSelect;
  outside: HTMLButtonElement;
}> {
  const fixture = TestBed.createComponent(SelectAccessorHost);

  fixture.detectChanges();

  const root = fixture.nativeElement as HTMLElement;
  const select = requiredElement<MndwSelect>(root, '#regular');
  const lazy = requiredElement<MndwSelect>(root, '#lazy');

  await Promise.all([select.updateComplete, lazy.updateComplete]);

  return {
    fixture,
    select,
    lazy,
    outside: requiredElement(root, '#outside'),
  };
}

function panel(): HTMLElement {
  return requiredElement(document, 'mndw-select-panel');
}

async function open(select: MndwSelect): Promise<HTMLElement> {
  await select.updateComplete;
  select.focus();
  select.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, composed: true}));
  await select.updateComplete;

  const opened = panel() as HTMLElement & {updateComplete: Promise<unknown>};

  await opened.updateComplete;
  await Promise.resolve();

  return opened;
}

function pressOnPanel(opened: HTMLElement, key: string): void {
  const listbox = opened.shadowRoot?.querySelector<HTMLElement>('[role="listbox"]');

  if (!listbox) {
    throw new Error('missing select listbox');
  }

  listbox.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, composed: true, cancelable: true}));
}

function clickOption(opened: HTMLElement, index: number): void {
  const option = opened.shadowRoot?.querySelectorAll<HTMLElement>('[role="option"]')[index];

  if (!option) {
    throw new Error(`missing option ${index}`);
  }

  option.click();
}

async function tabPick(select: MndwSelect): Promise<void> {
  const opened = await open(select);

  pressOnPanel(opened, 'ArrowDown');
  pressOnPanel(opened, 'Tab');
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

describe('MndwSelectValueAccessor value and forms integration', () => {
  it('writes values and reports a pick as a dirty change', async () => {
    const {fixture, select} = await createHost();

    expect(select.value).toBe('first');

    fixture.componentInstance.control.setValue(null);
    expect(select.value).toBe('');

    fixture.componentInstance.control.setValue('first');
    clickOption(await open(select), 1);

    expect(fixture.componentInstance.control.value).toBe('second');
    expect(fixture.componentInstance.control.dirty).toBe(true);
  });

  it('commits a Tab pick under updateOn blur', async () => {
    const {fixture, lazy} = await createHost();

    await tabPick(lazy);

    expect(fixture.componentInstance.lazy.value).toBe('second');
    expect(fixture.componentInstance.lazy.touched).toBe(true);
  });

  it('wins over ngDefaultControl', async () => {
    const fixture = TestBed.createComponent(DefaultSelectAccessorHost);

    fixture.detectChanges();

    const select = requiredElement<MndwSelect>(fixture.nativeElement as HTMLElement, 'mndw-select');

    await open(select);

    pressOnPanel(panel(), 'Escape');
    await tabPick(select);

    expect(fixture.componentInstance.control.value).toBe('second');
    expect(fixture.componentInstance.control.touched).toBe(true);
  });
});

describe('MndwSelectValueAccessor focus and touch tracking', () => {
  it.each(['escape', 'option', 'outside'] as const)(
    'keeps the blur value pending after %s until focus leaves',
    async (action) => {
      const {fixture, lazy, outside} = await createHost();
      let focusouts = 0;

      lazy.addEventListener(
        'focusout',
        () => {
          focusouts += 1;
        },
      );

      if (action === 'escape') {
        lazy.focus();
        outside.focus();
        expect(fixture.componentInstance.lazy.touched).toBe(true);
        fixture.componentInstance.lazy.markAsUntouched();

        focusouts = 0;

        pressOnPanel(await open(lazy), 'Escape');
      } else if (action === 'option') {
        clickOption(await open(lazy), 1);
      } else {
        await open(lazy);
        outside.dispatchEvent(new Event('pointerdown', {bubbles: true, composed: true}));
        await lazy.updateComplete;
        await Promise.resolve();
      }

      expect(focusouts).toBeGreaterThanOrEqual(1);
      expect(document.querySelector('mndw-select-panel')).toBeNull();
      expect(fixture.componentInstance.lazy.value).toBe('first');
      expect(fixture.componentInstance.lazy.touched).toBe(false);

      outside.focus();

      expect(fixture.componentInstance.lazy.value).toBe(action === 'option' ? 'second' : 'first');
      expect(fixture.componentInstance.lazy.touched).toBe(true);
    },
  );

  it('keeps touched off inside a shadow-DOM host', async () => {
    const fixture = TestBed.createComponent(ShadowSelectAccessorHost);

    fixture.detectChanges();

    const shadowRoot = (fixture.nativeElement as HTMLElement).shadowRoot;

    if (!shadowRoot) {
      throw new Error('missing component shadow root');
    }

    const select = requiredElement<MndwSelect>(shadowRoot, 'mndw-select');
    const outside = requiredElement<HTMLButtonElement>(shadowRoot, '#outside');

    pressOnPanel(await open(select), 'Escape');

    expect(fixture.componentInstance.control.touched).toBe(false);

    outside.focus();

    expect(fixture.componentInstance.control.touched).toBe(true);
  });
});

describe('MndwSelectValueAccessor disabled and removed hosts', () => {
  it.each(['disabled', 'removed'] as const)(
    'does not mark touched when %s while open',
    async (action) => {
      const {fixture, select} = await createHost();

      await open(select);

      if (action === 'disabled') {
        fixture.componentInstance.control.disable();
        await select.updateComplete;
        await Promise.resolve();
        expect(select.disabled).toBe(true);
      } else {
        select.remove();
        await Promise.resolve();
      }

      expect(document.querySelector('mndw-select-panel')).toBeNull();
      expect(fixture.componentInstance.control.touched).toBe(false);
    },
  );
});
