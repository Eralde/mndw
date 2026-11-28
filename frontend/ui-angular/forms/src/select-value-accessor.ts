import {Directive, ElementRef, HostListener, forwardRef, inject} from '@angular/core';
import {type ControlValueAccessor, NG_VALUE_ACCESSOR} from '@angular/forms';
import {type MndwSelect} from '@mndw/ui';

@Directive({
  selector: 'mndw-select[ngModel], mndw-select[formControl], mndw-select[formControlName]',
  standalone: true,
  providers: [
    {provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => MndwSelectValueAccessor), multi: true},
  ],
})
export class MndwSelectValueAccessor implements ControlValueAccessor {
  private readonly host = inject<ElementRef<MndwSelect>>(ElementRef);
  private onChange: (value: string) => void = (): void => {};
  private onTouched: () => void = (): void => {};
  private panelOpen = false;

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

  @HostListener('focusout')
  public handleFocusout(): void {
    if (!this.panelOpen) {
      this.onTouched();
    }
  }

  @HostListener('mndwselectopen')
  public handlePanelOpen(): void {
    this.panelOpen = true;
  }

  @HostListener('mndwselectclose')
  public handlePanelClose(): void {
    this.panelOpen = false;

    const host = this.host.nativeElement;

    if (!host.isConnected || host.disabled) {
      return;
    }

    // Touched means the panel closed with focus outside the select.
    if (!this.hasFocus()) {
      this.onTouched();
    }
  }

  private hasFocus(): boolean {
    let activeElement: Element | null = document.activeElement;

    while (activeElement !== null) {
      if (activeElement === this.host.nativeElement) {
        return true;
      }

      activeElement = activeElement.shadowRoot?.activeElement ?? null;
    }

    return false;
  }
}
