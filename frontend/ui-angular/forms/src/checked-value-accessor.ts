import {Directive, ElementRef, HostListener, forwardRef, inject} from '@angular/core';
import {type ControlValueAccessor, NG_VALUE_ACCESSOR} from '@angular/forms';
import {type MndwCheckbox, type MndwSwitch} from '@mndw/ui';

@Directive({
  selector: 'mndw-checkbox[ngModel], mndw-checkbox[formControl], mndw-checkbox[formControlName], '
    + 'mndw-switch[ngModel], mndw-switch[formControl], mndw-switch[formControlName]',
  standalone: true,
  providers: [
    {provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => MndwCheckedValueAccessor), multi: true},
  ],
})
export class MndwCheckedValueAccessor implements ControlValueAccessor {
  private readonly host = inject<ElementRef<MndwCheckbox | MndwSwitch>>(ElementRef);
  private onChange: (value: boolean) => void = (): void => {};
  private onTouched: () => void = (): void => {};

  public writeValue(value: unknown): void {
    this.host.nativeElement.checked = value === true;
  }

  public registerOnChange(fn: (value: boolean) => void): void {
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
    this.onChange(this.host.nativeElement.checked);
  }

  @HostListener('blur')
  public handleBlur(): void {
    this.onTouched();
  }
}
