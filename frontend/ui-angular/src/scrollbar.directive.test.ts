import {Component, NgZone, provideZoneChangeDetection, signal} from '@angular/core';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import type {AttachedScrollbar, ScrollbarOptions, ScrollbarOverscroll} from '@mndw/ui';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MndwScrollbarDirective} from './scrollbar.directive.js';

// Every core call the directive makes, in order, so a test can tell an option update from a re-attach.
const log = vi.hoisted((): string[] => []);
// Whether each attach ran inside the Angular zone: the core's listeners and frames join the zone current at attach.
const inZone = vi.hoisted((): boolean[] => []);

vi.mock('@mndw/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mndw/ui')>();
  const {NgZone: Zone} = await import('@angular/core');
  const attachScrollbar = (element: HTMLElement, options?: ScrollbarOptions): AttachedScrollbar => {
    const attached = actual.attachScrollbar(element, options);
    const detach = (): void => {
      log.push('detach');
      attached();
    };

    log.push(`attach ${options?.overscroll ?? 'auto'}`);
    inZone.push(Zone.isInAngularZone());

    return Object.assign(
      detach,
      {
        detach,
        setOverscroll: (overscroll: ScrollbarOverscroll): void => {
          log.push(`set ${overscroll}`);
          attached.setOverscroll(overscroll);
        },
        refresh: attached.refresh,
      },
    );
  };

  return {...actual, attachScrollbar};
});

@Component({
  selector: 'scrollbar-host',
  standalone: true,
  imports: [MndwScrollbarDirective],
  template: `
    @if (shown()) {
      <div class="scroller" mndwScrollbar [overscroll]="overscroll()">{{ label() }}</div>
    }
    <nav class="plain" mndwScrollbar></nav>
  `,
})
class ScrollbarHost {
  public overscroll = signal<ScrollbarOverscroll>('contain');
  public shown = signal(true);
  public label = signal('first');
}

let fixture: ComponentFixture<ScrollbarHost>;

const query = (selector: string): HTMLElement | null =>
  (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(selector);
const layer = (element: HTMLElement | null): HTMLElement | null | undefined =>
  element?.shadowRoot?.querySelector('.layer');

const create = (): void => {
  fixture = TestBed.createComponent(ScrollbarHost);

  fixture.detectChanges();
};

beforeEach(() => {
  log.length = 0;
  inZone.length = 0;

  TestBed.resetTestingModule();
});

afterEach(() => {
  fixture.destroy();

  document.body.innerHTML = '';
});

describe('mndwScrollbar', () => {
  beforeEach(create);

  it('attaches the bar after the view is ready, with the bound overscroll', () => {
    const element = query('.scroller');

    expect(log).toEqual(['attach contain', 'attach auto']);
    expect(layer(element)?.hidden).toBe(false);
    expect(layer(query('.plain'))?.hidden).toBe(false);
    expect(element?.style.overscrollBehavior).toBe('contain');
  });

  it('applies an overscroll change without re-attaching', () => {
    const element = query('.scroller');

    fixture.componentInstance.overscroll.set('none');
    fixture.detectChanges();

    expect(element?.style.overscrollBehavior).toBe('none');

    fixture.componentInstance.overscroll.set('auto');
    fixture.detectChanges();

    expect(log).toEqual(['attach contain', 'attach auto', 'set none', 'set auto']);
    expect(element?.style.overscrollBehavior).toBe('');
    expect(layer(element)?.hidden).toBe(false);
  });

  it('does not attach again on an unrelated change', () => {
    fixture.componentInstance.label.set('second');
    fixture.detectChanges();

    expect(query('.scroller')?.textContent).toBe('second');
    expect(log).toEqual(['attach contain', 'attach auto']);
  });

  it('detaches when the element is destroyed', () => {
    const element = query('.scroller');

    fixture.componentInstance.shown.set(false);
    fixture.detectChanges();

    expect(log).toEqual(['attach contain', 'attach auto', 'detach']);
    expect(layer(element)?.hidden).toBe(true);
    expect(element?.style.overscrollBehavior).toBe('');
  });
});

describe('mndwScrollbar in a zone app', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({providers: [provideZoneChangeDetection()]});
    create();
  });

  it('attaches outside the Angular zone, so scrolling does not run change detection', () => {
    // A real zone: inside `run`, code is in the Angular zone (a zoneless app's NoopNgZone would say false).
    expect(TestBed.inject(NgZone).run(() => NgZone.isInAngularZone())).toBe(true);
    expect(log).toEqual(['attach contain', 'attach auto']);
    expect(inZone).toEqual([false, false]);
  });
});
