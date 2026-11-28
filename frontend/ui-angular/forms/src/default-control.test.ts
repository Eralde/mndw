import {CUSTOM_ELEMENTS_SCHEMA, Component} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {FormControl, ReactiveFormsModule} from '@angular/forms';
import {describe, expect, it} from 'vitest';
import {type MndwInput, type MndwRadioGroup, type MndwSegmented, type MndwSelect, type MndwSlider} from '@mndw/ui';

@Component({
  selector: 'default-control-host',
  standalone: true,
  imports: [ReactiveFormsModule],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <mndw-input ngDefaultControl [formControl]="inputControl"></mndw-input>
    <mndw-select ngDefaultControl [formControl]="selectControl">
      <mndw-option value="first">First</mndw-option>
      <mndw-option value="second">Second</mndw-option>
    </mndw-select>
    <mndw-slider ngDefaultControl [formControl]="sliderControl" min="2" max="10" step="1"></mndw-slider>
    <mndw-segmented ngDefaultControl [formControl]="segmentedControl">
      <mndw-segment value="a">A</mndw-segment>
      <mndw-segment value="b">B</mndw-segment>
      <mndw-segment value="c">C</mndw-segment>
    </mndw-segmented>
    <mndw-radio-group ngDefaultControl [formControl]="radioControl">
      <mndw-radio value="a">A</mndw-radio>
      <mndw-radio value="b">B</mndw-radio>
      <mndw-radio value="c">C</mndw-radio>
    </mndw-radio-group>
    <button id="outside">Outside</button>
  `,
})
class DefaultControlHost {
  public inputControl = new FormControl('start');
  public selectControl = new FormControl('first');
  public sliderControl = new FormControl(5);
  public segmentedControl = new FormControl('a');
  public radioControl = new FormControl('a');
}

function requiredElement<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (!element) {
    throw new Error(`missing ${selector}`);
  }

  return element;
}

async function createHost(): Promise<{
  fixture: ReturnType<typeof TestBed.createComponent<DefaultControlHost>>;
  input: MndwInput;
  select: MndwSelect;
  slider: MndwSlider;
  segmented: MndwSegmented;
  radio: MndwRadioGroup;
  outside: HTMLButtonElement;
}> {
  const fixture = TestBed.createComponent(DefaultControlHost);

  fixture.detectChanges();

  const root = fixture.nativeElement as HTMLElement;
  const input = requiredElement<MndwInput>(root, 'mndw-input');
  const select = requiredElement<MndwSelect>(root, 'mndw-select');
  const slider = requiredElement<MndwSlider>(root, 'mndw-slider');
  const segmented = requiredElement<MndwSegmented>(root, 'mndw-segmented');
  const radio = requiredElement<MndwRadioGroup>(root, 'mndw-radio-group');

  await Promise.all([
    input.updateComplete,
    select.updateComplete,
    slider.updateComplete,
    segmented.updateComplete,
    radio.updateComplete,
  ]);

  return {fixture, input, select, slider, segmented, radio, outside: requiredElement(root, '#outside')};
}

function innerInput(element: MndwInput): HTMLInputElement {
  const field = element.shadowRoot?.querySelector('input');

  if (!field) {
    throw new Error('missing inner input');
  }

  return field;
}

describe('ngDefaultControl recipes', () => {
  it('reads and writes mndw-input values', async () => {
    const {fixture, input} = await createHost();
    const field = innerInput(input);

    field.value = 'typed';
    field.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    expect(fixture.componentInstance.inputControl.value).toBe('typed');

    fixture.componentInstance.inputControl.setValue('written');
    expect(input.value).toBe('written');
  });

  it('updates mndw-input once with final composition text', async () => {
    const {fixture, input} = await createHost();
    const field = innerInput(input);
    let emissions = 0;

    fixture.componentInstance.inputControl.valueChanges.subscribe(() => {
      emissions += 1;
    });

    field.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true, composed: true}));
    field.value = 'intermediate';
    field.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    field.value = 'final';
    field.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, composed: true}));

    expect(fixture.componentInstance.inputControl.value).toBe('final');
    expect(emissions).toBe(1);
  });

  it('resets mndw-input without native events', async () => {
    const {fixture, input} = await createHost();
    let events = 0;

    input.addEventListener('input', () => {
      events += 1;
    });
    input.addEventListener('change', () => {
      events += 1;
    });

    fixture.componentInstance.inputControl.reset();

    expect(input.value).toBe('');
    expect(events).toBe(0);
  });
});

describe('ngDefaultControl select recipe', () => {
  it('reads mndw-select changes', async () => {
    const {fixture, select} = await createHost();
    const trigger = select.shadowRoot?.querySelector<HTMLElement>('[part="trigger"]');

    if (!trigger) {
      throw new Error('missing select trigger');
    }

    trigger.click();
    await select.updateComplete;

    const panel = requiredElement<HTMLElement>(document, 'mndw-select-panel');

    await (panel as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;

    const options = panel.shadowRoot?.querySelectorAll<HTMLElement>('[role="option"]');
    const secondOption = options?.[1];

    if (!secondOption) {
      throw new Error('missing second select option');
    }

    secondOption.click();

    expect(fixture.componentInstance.selectControl.value).toBe('second');
  });
});

describe('ngDefaultControl range and group recipes', () => {
  it('reads mndw-slider steps as numbers and resets to min', async () => {
    const {fixture, slider} = await createHost();

    slider.focus();
    slider.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
    expect(fixture.componentInstance.sliderControl.value).toBe(6);
    expect(typeof fixture.componentInstance.sliderControl.value).toBe('number');

    fixture.componentInstance.sliderControl.reset();
    await slider.updateComplete;

    expect(slider.value).toBe(slider.min);
  });

  it('shows ngDefaultControl does not mark segmented or radio groups touched', async () => {
    const {fixture, segmented, radio, outside} = await createHost();

    requiredElement<HTMLElement>(segmented, 'mndw-segment[value="b"]').click();
    requiredElement<HTMLElement>(radio, 'mndw-radio[value="b"]').click();
    expect(fixture.componentInstance.segmentedControl.value).toBe('b');
    expect(fixture.componentInstance.radioControl.value).toBe('b');

    requiredElement<HTMLElement>(segmented, 'mndw-segment[value="b"]').focus();
    requiredElement<HTMLElement>(radio, 'mndw-radio[value="b"]').focus();
    outside.focus();

    expect(fixture.componentInstance.segmentedControl.touched).toBe(false);
    expect(fixture.componentInstance.radioControl.touched).toBe(false);
  });

  it('marks slider touched when focus leaves its host', async () => {
    const {fixture, slider, outside} = await createHost();

    slider.focus();
    outside.focus();

    expect(fixture.componentInstance.sliderControl.touched).toBe(true);
  });

  it('marks input and select touched when blur is dispatched on each host by hand', async () => {
    const {fixture, input, select} = await createHost();

    input.dispatchEvent(new FocusEvent('blur'));
    select.dispatchEvent(new FocusEvent('blur'));

    expect(fixture.componentInstance.inputControl.touched).toBe(true);
    expect(fixture.componentInstance.selectControl.touched).toBe(true);
  });
});
