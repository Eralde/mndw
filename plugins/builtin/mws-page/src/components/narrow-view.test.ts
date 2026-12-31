import {Component} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {narrowView} from './narrow-view';

@Component({selector: 'mws-narrow-probe', standalone: true, template: ''})
class ProbeComponent {
  public readonly narrow = narrowView();
}

describe('narrowView', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function observe(): {report: (width: number) => void; disconnected: () => boolean} {
    let target: Element | null = null;
    let callback: (entries: unknown[]) => void = () => undefined;
    let disconnected = false;

    vi.stubGlobal(
      'ResizeObserver',
      class {
        public constructor(onResize: (entries: unknown[]) => void) {
          callback = onResize;
        }

        public observe(element: Element): void {
          target = element;
        }

        public disconnect(): void {
          disconnected = true;
        }
      },
    );

    return {report: (width) => callback([{target, contentRect: {width}}]), disconnected: () => disconnected};
  }

  it('follows the width of the component, and a width of 0 (a hidden tab) switches nothing', () => {
    const sizes = observe();
    const probe = TestBed.createComponent(ProbeComponent).componentInstance;
    const seen: boolean[] = [];

    for (const width of [1000, 0, 320, 0, 639, 640, 0, 1000]) {
      sizes.report(width);
      seen.push(probe.narrow());
    }

    expect(seen).toEqual([false, false, true, true, true, false, false, false]);
  });

  it('starts narrow in a window narrower than the limit, so a hidden list on a phone is not built wide first', () => {
    vi.stubGlobal('innerWidth', 375);

    const sizes = observe();
    const probe = TestBed.createComponent(ProbeComponent).componentInstance;

    sizes.report(0);

    expect(probe.narrow()).toBe(true);
  });

  it('leaves no observer behind when the component is destroyed', () => {
    const sizes = observe();
    const fixture = TestBed.createComponent(ProbeComponent);

    expect(sizes.disconnected()).toBe(false);
    fixture.destroy();
    expect(sizes.disconnected()).toBe(true);
  });

  it('stays wide where there is no way to measure', () => {
    vi.stubGlobal('ResizeObserver', undefined);

    expect(TestBed.createComponent(ProbeComponent).componentInstance.narrow()).toBe(false);
  });
});
