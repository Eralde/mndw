import {
  type AfterViewInit,
  Directive,
  ElementRef,
  Input,
  NgZone,
  type OnChanges,
  type OnDestroy,
  inject,
} from '@angular/core';
import {type AttachedReorder, type ReorderOptions, attachReorder} from '@mndw/ui';

/**
 * `mndwReorder`: attaches row reordering to a list. Bind the options with
 * `<ul [mndwReorder]="options">` and give its rows the `data-mndw-reorder-*` attributes.
 * It attaches after the view is ready, updates options without re-attaching, and detaches on destroy. The controller
 * listeners run outside Angular's zone, while `onMove` and `announce` run inside it.
 */
@Directive({
  selector: '[mndwReorder]',
  standalone: true,
})
export class MndwReorderDirective implements AfterViewInit, OnChanges, OnDestroy {
  @Input({required: true})
  public mndwReorder!: ReorderOptions;

  private readonly element: ElementRef<HTMLElement> = inject(ElementRef);
  private readonly zone = inject(NgZone);
  private attached: AttachedReorder | null = null;

  public ngOnChanges(): void {
    if (this.attached !== null) {
      this.attached.update(this.withZone(this.mndwReorder));
    }
  }

  public ngAfterViewInit(): void {
    this.attached = this.zone.runOutsideAngular(() =>
      attachReorder(this.element.nativeElement, this.withZone(this.mndwReorder))
    );
  }

  public ngOnDestroy(): void {
    this.attached?.detach();

    this.attached = null;
  }

  private withZone(options: ReorderOptions): ReorderOptions {
    const onMove: ReorderOptions['onMove'] = (move) => this.zone.run(() => options.onMove(move));

    return new Proxy(
      options,
      {
        get: (target, property, receiver): unknown => {
          if (property === 'onMove') {
            return onMove;
          }

          if (property === 'announce') {
            const announce: ReorderOptions['announce'] = Reflect.get(target, property, receiver);

            if (announce === undefined) {
              return undefined;
            }

            return (text: string, kind: 'moved'): void => this.zone.run(() => announce(text, kind));
          }

          return Reflect.get(target, property, receiver) as unknown;
        },
      },
    );
  }
}
