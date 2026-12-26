import {Component, NgZone, provideZoneChangeDetection, signal} from '@angular/core';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import type {AttachedReorder, ReorderOptions} from '@mndw/ui';
import {moveReorderRow} from '@mndw/ui/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MndwReorderDirective} from './reorder.directive.js';

const log = vi.hoisted((): string[] => []);
const inZone = vi.hoisted((): boolean[] => []);

vi.mock('@mndw/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mndw/ui')>();
  const {NgZone: Zone} = await import('@angular/core');
  const attachReorder = (element: HTMLElement, options: ReorderOptions): AttachedReorder => {
    const attached = actual.attachReorder(element, options);
    const detach = (): void => {
      log.push('detach');
      attached.detach();
    };

    log.push('attach');
    inZone.push(Zone.isInAngularZone());

    return Object.assign(
      detach,
      {
        detach,
        update: (next: ReorderOptions): void => {
          log.push('update');
          attached.update(next);
        },
        cancel: (): void => attached.cancel(),
      },
    );
  };

  return {...actual, attachReorder};
});

@Component({
  selector: 'reorder-host',
  standalone: true,
  imports: [MndwReorderDirective],
  template: `
    @if (shown()) {
      <ul class="list" tabindex="-1" [mndwReorder]="options()">
        <li data-mndw-reorder-id="a"><button data-mndw-reorder-handle>a</button></li>
        <li data-mndw-reorder-id="b"><button data-mndw-reorder-handle>b</button></li>
        <li data-mndw-reorder-id="c"><button data-mndw-reorder-handle>c</button></li>
      </ul>
    }
    <span>{{ label() }}</span>
  `,
})
class ReorderHost {
  public options = signal<ReorderOptions>({onMove: () => undefined});
  public shown = signal(true);
  public label = signal('first');
}

let fixture: ComponentFixture<ReorderHost>;

const list = (): HTMLUListElement | null => (fixture.nativeElement as HTMLElement).querySelector('.list');

const create = (): void => {
  fixture = TestBed.createComponent(ReorderHost);

  fixture.detectChanges();
};

beforeEach(() => {
  log.length = 0;
  inZone.length = 0;

  TestBed.resetTestingModule();
  TestBed.configureTestingModule({providers: [provideZoneChangeDetection()]});
});

afterEach(() => {
  fixture.destroy();
  vi.restoreAllMocks();

  document.body.innerHTML = '';
});

describe('mndwReorder', () => {
  it('attaches, updates options without re-attaching, and runs onMove inside the zone', async () => {
    const firstMove = vi.fn();
    let element: HTMLUListElement | null = null;
    const moveInZone: boolean[] = [];
    const secondMove = vi.fn((move: Parameters<ReorderOptions['onMove']>[0]) => {
      moveInZone.push(NgZone.isInAngularZone());

      const currentList = element;
      const row = currentList?.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
      const before = move.beforeId === null
        ? null
        : currentList?.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`) ?? null;

      if (currentList !== null && row !== null && row !== undefined) {
        currentList.insertBefore(row, before);
      }
    });
    const announceInZone: boolean[] = [];
    const announce = (): void => {
      announceInZone.push(NgZone.isInAngularZone());
    };

    create();

    element = list();

    if (element === null) {
      throw new Error('expected reorder list');
    }

    expect(inZone).toEqual([false]);
    expect(log).toEqual(['attach']);

    fixture.componentInstance.options.set({onMove: firstMove});
    fixture.detectChanges();
    fixture.componentInstance.options.set({onMove: secondMove, announce});
    fixture.detectChanges();

    await moveReorderRow(element, 'b', {parentId: null, index: 0});

    expect(log).toEqual(['attach', 'update', 'update']);
    expect(firstMove).not.toHaveBeenCalled();
    expect(secondMove).toHaveBeenCalledWith(expect.objectContaining({id: 'b', via: 'pointer'}));
    expect(moveInZone).toEqual([true]);
    expect(announceInZone).toEqual([true]);
  });

  it('does not attach again on unrelated changes', () => {
    create();
    fixture.componentInstance.label.set('second');
    fixture.detectChanges();

    expect(log).toEqual(['attach']);
  });

  it('detaches when the list is destroyed', () => {
    create();
    fixture.componentInstance.shown.set(false);
    fixture.detectChanges();

    expect(log).toEqual(['attach', 'detach']);
  });
});
