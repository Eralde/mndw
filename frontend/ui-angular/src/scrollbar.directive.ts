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
import {type AttachedScrollbar, type ScrollbarOverscroll, attachScrollbar} from '@mndw/ui';

/**
 * `mndwScrollbar`: draws the shared mndw scrollbar on an element you own. Write `<div mndwScrollbar>` or
 * `<nav mndwScrollbar overscroll="contain">`. See `attachScrollbar` in `@mndw/ui` for what the element needs (a `div`,
 * `main`, `nav`, `section` or `aside`; layout on one plain child; the `--mndw-scrollbar-gutter` variable).
 *
 * The bar is attached in `ngAfterViewInit`, an `overscroll` change is applied without re-attaching, and the bar is
 * detached in `ngOnDestroy`. The attach runs outside the Angular zone, so in an app with zone change detection the
 * bar's scroll and pointer listeners and its frames do not trigger change detection.
 */
@Directive({
  selector: '[mndwScrollbar]',
  standalone: true,
})
export class MndwScrollbarDirective implements AfterViewInit, OnChanges, OnDestroy {
  /** The element's `overscroll-behavior`; `auto` leaves the page's CSS in charge. */
  @Input()
  public overscroll: ScrollbarOverscroll = 'auto';

  private readonly element: ElementRef<HTMLElement> = inject(ElementRef);
  private readonly zone = inject(NgZone);
  private attached: AttachedScrollbar | null = null;

  public ngOnChanges(): void {
    this.attached?.setOverscroll(this.overscroll);
  }

  public ngAfterViewInit(): void {
    this.attached = this.zone.runOutsideAngular(() =>
      attachScrollbar(this.element.nativeElement, {overscroll: this.overscroll})
    );
  }

  public ngOnDestroy(): void {
    this.attached?.();

    this.attached = null;
  }
}
