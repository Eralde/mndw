import {ApplicationRef, Component, signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {keepEntryFocus} from './keep-entry-focus';

const restore = vi.fn();
const hold = vi.fn(() => restore);

@Component({selector: 'entry-list', template: '<button class="entry" data-entry-id="a">A</button>'})
class EntryListComponent {
  public readonly order = signal('a');

  public constructor() {
    keepEntryFocus(() => this.order(), hold);
  }
}

describe('keepEntryFocus', () => {
  beforeEach(() => {
    hold.mockClear();
    restore.mockClear();
    TestBed.resetTestingModule();
  });

  function render(): ReturnType<typeof TestBed.createComponent<EntryListComponent>> {
    const fixture = TestBed.createComponent(EntryListComponent);

    fixture.detectChanges();
    TestBed.inject(ApplicationRef).tick();
    hold.mockClear();
    restore.mockClear();

    return fixture;
  }

  it('notes where the cards are when the order changes, and puts the page back once they are drawn', () => {
    const fixture = render();

    fixture.componentInstance.order.set('b');
    fixture.detectChanges();
    TestBed.inject(ApplicationRef).tick();

    expect(hold).toHaveBeenCalledWith(fixture.nativeElement);
    expect(restore).toHaveBeenCalledOnce();
  });

  it('leaves the page alone while nothing changed, and while a finger is on the list', () => {
    const fixture = render();

    fixture.detectChanges();

    expect(hold).not.toHaveBeenCalled();

    const touch = new Event('touchstart');

    fixture.nativeElement.dispatchEvent(touch);
    fixture.componentInstance.order.set('c');
    fixture.detectChanges();
    TestBed.inject(ApplicationRef).tick();

    expect(hold).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });
});
