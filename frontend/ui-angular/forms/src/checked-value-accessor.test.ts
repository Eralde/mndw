import {CUSTOM_ELEMENTS_SCHEMA, Component} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {FormControl, ReactiveFormsModule} from '@angular/forms';
import {describe, expect, it} from 'vitest';
import {type MndwCheckbox, type MndwSwitch} from '@mndw/ui';
import {MndwCheckedValueAccessor} from './checked-value-accessor.js';

@Component({
  selector: 'checked-accessor-host',
  standalone: true,
  imports: [ReactiveFormsModule, MndwCheckedValueAccessor],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <mndw-checkbox [formControl]="checkbox"></mndw-checkbox>
    <mndw-switch [formControl]="switchControl"></mndw-switch>
  `,
})
class CheckedAccessorHost {
  public checkbox = new FormControl(true);
  public switchControl = new FormControl(true);
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (!element) {
    throw new Error(`missing ${selector}`);
  }

  return element;
}

function createHost(): {
  fixture: ReturnType<typeof TestBed.createComponent<CheckedAccessorHost>>;
  checkbox: MndwCheckbox;
  toggle: MndwSwitch;
} {
  const fixture = TestBed.createComponent(CheckedAccessorHost);

  fixture.detectChanges();

  return {
    fixture,
    checkbox: requiredElement(fixture.nativeElement as HTMLElement, 'mndw-checkbox'),
    toggle: requiredElement(fixture.nativeElement as HTMLElement, 'mndw-switch'),
  };
}

describe('MndwCheckedValueAccessor', () => {
  it('writes initial checked values and reports clicks as dirty changes', () => {
    const {fixture, checkbox, toggle} = createHost();

    expect(checkbox.checked).toBe(true);
    checkbox.click();
    expect(fixture.componentInstance.checkbox.value).toBe(false);
    expect(fixture.componentInstance.checkbox.dirty).toBe(true);

    expect(toggle.checked).toBe(true);
    toggle.click();
    expect(fixture.componentInstance.switchControl.value).toBe(false);
    expect(fixture.componentInstance.switchControl.dirty).toBe(true);
  });

  it('writes programmatic values without dispatching change', () => {
    const {fixture, checkbox, toggle} = createHost();
    let changes = 0;

    checkbox.addEventListener(
      'change',
      () => {
        changes += 1;
      },
    );
    toggle.addEventListener(
      'change',
      () => {
        changes += 1;
      },
    );

    fixture.componentInstance.checkbox.setValue(true);
    fixture.componentInstance.switchControl.setValue(true);

    expect(checkbox.checked).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(changes).toBe(0);
  });

  it('writes disabled state and ignores clicks while disabled', () => {
    const {fixture, checkbox, toggle} = createHost();

    fixture.componentInstance.checkbox.disable();
    fixture.componentInstance.switchControl.disable();
    expect(checkbox.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);

    checkbox.click();
    toggle.click();

    expect(fixture.componentInstance.checkbox.value).toBe(true);
    expect(fixture.componentInstance.switchControl.value).toBe(true);
  });

  it('writes null resets as unchecked', () => {
    const {fixture, checkbox, toggle} = createHost();

    fixture.componentInstance.checkbox.reset();
    fixture.componentInstance.switchControl.reset();

    expect(checkbox.checked).toBe(false);
    expect(toggle.checked).toBe(false);
  });

  it('marks checkbox and switch controls touched on blur', () => {
    const {fixture, checkbox, toggle} = createHost();

    checkbox.dispatchEvent(new FocusEvent('blur'));
    toggle.dispatchEvent(new FocusEvent('blur'));

    expect(fixture.componentInstance.checkbox.touched).toBe(true);
    expect(fixture.componentInstance.switchControl.touched).toBe(true);
  });

  it('keeps the control value while a change is canceled, and follows control.setValue after a confirm', () => {
    const {fixture, checkbox, toggle} = createHost();
    const {checkbox: checkboxControl, switchControl} = fixture.componentInstance;
    const changes: string[] = [];

    for (const element of [checkbox, toggle]) {
      element.addEventListener('mndwbeforechange', (event) => event.preventDefault());
      element.addEventListener('change', () => changes.push(element.localName));
    }

    checkbox.click();
    toggle.click();

    // canceled: the elements, the controls and the dirty flags are all untouched
    expect([checkbox.checked, toggle.checked]).toEqual([true, true]);
    expect([checkboxControl.value, switchControl.value]).toEqual([true, true]);
    expect([checkboxControl.dirty, switchControl.dirty]).toEqual([false, false]);

    // confirmed: the caller applies it through the control, which writes the element without a change event
    checkboxControl.setValue(false);
    switchControl.setValue(false);

    expect([checkbox.checked, toggle.checked]).toEqual([false, false]);
    expect([checkboxControl.value, switchControl.value]).toEqual([false, false]);
    expect(changes).toEqual([]);
  });
});
