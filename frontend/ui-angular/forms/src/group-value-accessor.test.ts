import {CUSTOM_ELEMENTS_SCHEMA, Component} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {FormControl, ReactiveFormsModule} from '@angular/forms';
import {describe, expect, it} from 'vitest';
import {type MndwRadioGroup, type MndwSegmented} from '@mndw/ui';
import {MndwGroupValueAccessor} from './group-value-accessor.js';

@Component({
  selector: 'group-accessor-host',
  standalone: true,
  imports: [ReactiveFormsModule, MndwGroupValueAccessor],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <mndw-segmented [formControl]="segmented">
      <mndw-segment value="a">A</mndw-segment>
      <mndw-segment value="b">B</mndw-segment>
      <mndw-segment value="c">C</mndw-segment>
    </mndw-segmented>
    <mndw-radio-group [formControl]="radio">
      <mndw-radio value="a">A</mndw-radio>
      <mndw-radio value="b">B</mndw-radio>
      <mndw-radio value="c">C</mndw-radio>
    </mndw-radio-group>
    <mndw-segmented [formControl]="blurControl">
      <mndw-segment value="a">A</mndw-segment>
      <mndw-segment value="b">B</mndw-segment>
      <mndw-segment value="c">C</mndw-segment>
    </mndw-segmented>
    <button id="outside">Outside</button>
  `,
})
class GroupAccessorHost {
  public segmented = new FormControl('a');
  public radio = new FormControl('a');
  public blurControl = new FormControl('a', {updateOn: 'blur'});
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (!element) {
    throw new Error(`missing ${selector}`);
  }

  return element;
}

async function createHost(): Promise<{
  fixture: ReturnType<typeof TestBed.createComponent<GroupAccessorHost>>;
  segmented: MndwSegmented;
  radio: MndwRadioGroup;
  blurGroup: MndwSegmented;
  outside: HTMLButtonElement;
}> {
  const fixture = TestBed.createComponent(GroupAccessorHost);

  fixture.detectChanges();

  const segmented = requiredElement<MndwSegmented>(fixture.nativeElement as HTMLElement, 'mndw-segmented');
  const radio = requiredElement<MndwRadioGroup>(fixture.nativeElement as HTMLElement, 'mndw-radio-group');
  const blurGroup = requiredElement<MndwSegmented>(fixture.nativeElement as HTMLElement, 'mndw-segmented:last-of-type');

  await Promise.all([segmented.updateComplete, radio.updateComplete, blurGroup.updateComplete]);

  return {
    fixture,
    segmented,
    radio,
    blurGroup,
    outside: requiredElement(fixture.nativeElement as HTMLElement, '#outside'),
  };
}

function clickValue(group: HTMLElement, selector: string): void {
  requiredElement<HTMLElement>(group, selector).click();
}

describe('MndwGroupValueAccessor', () => {
  it('writes initial values and reports clicks as dirty changes', async () => {
    const {fixture, segmented, radio} = await createHost();

    expect(segmented.value).toBe('a');
    clickValue(segmented, 'mndw-segment[value="b"]');
    expect(fixture.componentInstance.segmented.value).toBe('b');
    expect(fixture.componentInstance.segmented.dirty).toBe(true);

    expect(radio.value).toBe('a');
    clickValue(radio, 'mndw-radio[value="b"]');
    expect(fixture.componentInstance.radio.value).toBe('b');
    expect(fixture.componentInstance.radio.dirty).toBe(true);
  });

  it('writes programmatic values and null resets without change events', async () => {
    const {fixture, segmented, radio} = await createHost();
    let changes = 0;

    segmented.addEventListener(
      'change',
      () => {
        changes += 1;
      },
    );
    radio.addEventListener(
      'change',
      () => {
        changes += 1;
      },
    );

    fixture.componentInstance.segmented.setValue('c');
    fixture.componentInstance.radio.setValue('c');
    expect(segmented.value).toBe('c');
    expect(radio.value).toBe('c');

    fixture.componentInstance.segmented.reset();
    fixture.componentInstance.radio.reset();

    expect(segmented.value).toBe('');
    expect(radio.value).toBe('');
    expect(changes).toBe(0);
  });

  it('writes disabled state and ignores clicks while disabled', async () => {
    const {fixture, segmented, radio} = await createHost();

    fixture.componentInstance.segmented.disable();
    fixture.componentInstance.radio.disable();
    expect(segmented.disabled).toBe(true);
    expect(radio.disabled).toBe(true);

    clickValue(segmented, 'mndw-segment[value="b"]');
    clickValue(radio, 'mndw-radio[value="b"]');

    expect(fixture.componentInstance.segmented.value).toBe('a');
    expect(fixture.componentInstance.radio.value).toBe('a');
  });
});

describe('MndwGroupValueAccessor focus handling', () => {
  it('marks controls touched only when focus leaves the group', async () => {
    const {fixture, segmented, outside} = await createHost();
    const first = requiredElement<HTMLElement>(segmented, 'mndw-segment[value="a"]');

    first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
    expect(fixture.componentInstance.segmented.touched).toBe(false);

    outside.focus();
    expect(fixture.componentInstance.segmented.touched).toBe(true);
  });

  it('commits updateOn blur values when focus leaves the group', async () => {
    const {fixture, blurGroup, outside} = await createHost();

    requiredElement<HTMLElement>(blurGroup, 'mndw-segment[value="a"]').focus();
    clickValue(blurGroup, 'mndw-segment[value="b"]');
    expect(fixture.componentInstance.blurControl.value).toBe('a');

    outside.focus();

    expect(fixture.componentInstance.blurControl.value).toBe('b');
  });
});
