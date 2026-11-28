import {Directive, ElementRef, HostListener, forwardRef, inject} from '@angular/core';
import {type ControlValueAccessor, NG_VALUE_ACCESSOR} from '@angular/forms';
import {type MndwRadioGroup, type MndwSegmented} from '@mndw/ui';

@Directive({
  selector: 'mndw-segmented[ngModel], mndw-segmented[formControl], mndw-segmented[formControlName], '
    + 'mndw-radio-group[ngModel], mndw-radio-group[formControl], mndw-radio-group[formControlName]',
  standalone: true,
  providers: [
    {provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => MndwGroupValueAccessor), multi: true},
  ],
})
export class MndwGroupValueAccessor implements ControlValueAccessor {
  private readonly host = inject<ElementRef<MndwSegmented | MndwRadioGroup>>(ElementRef);
  private onChange: (value: string) => void = (): void => {};
  private onTouched: () => void = (): void => {};

  public writeValue(value: unknown): void {
    this.host.nativeElement.value = value === null || value === undefined
      ? ''
      : String(value as string | number | boolean | bigint | symbol);
  }

  public registerOnChange(fn: (value: string) => void): void {
    this.onChange = fn;
  }

  public registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  public setDisabledState(isDisabled: boolean): void {
    this.host.nativeElement.disabled = isDisabled;
  }

  @HostListener('change')
  public handleChange(): void {
    this.onChange(this.host.nativeElement.value);
  }

  @HostListener('focusout', ['$event'])
  public handleFocusout(event: FocusEvent): void {
    if (!(event.relatedTarget instanceof Node && this.host.nativeElement.contains(event.relatedTarget))) {
      this.onTouched();
    }
  }
}
