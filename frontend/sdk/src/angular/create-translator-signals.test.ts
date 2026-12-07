// @vitest-environment happy-dom

import 'zone.js';
import '@angular/compiler';
import {Component, DestroyRef, InjectionToken, inject} from '@angular/core';
import {TestBed, getTestBed} from '@angular/core/testing';
import {BrowserTestingModule, platformBrowserTesting} from '@angular/platform-browser/testing';
import {afterEach, beforeAll, describe, expect, it} from 'vitest';
import {createTestI18n} from '../testing/i18n.js';
import type {Translator} from '../translator.js';
import {createTranslatorSignals} from './create-translator-signals.js';

const TRANSLATOR = new InjectionToken<Translator>('TEST_TRANSLATOR');

@Component({
  standalone: true,
  template: '<span data-testid="probe">{{ translator.t("message") }}</span>',
})
class ProbeComponent {
  public readonly translator = inject(TRANSLATOR);
}

// Each formatter gets a template of its own: a `t()` read in the same view would mark it dirty and hide a missing
// revision read in the formatter.
@Component({
  standalone: true,
  template: '<span>{{ translator.formatDuration(1672, {style: "long"}) }}</span>',
})
class DurationProbeComponent {
  public readonly translator = inject(TRANSLATOR);
}

@Component({
  standalone: true,
  template: '<span>{{ translator.formatBytes(1500) }}</span>',
})
class BytesProbeComponent {
  public readonly translator = inject(TRANSLATOR);
}

@Component({
  standalone: true,
  template: '<span>{{ translator.formatSpeed(1500) }}</span>',
})
class SpeedProbeComponent {
  public readonly translator = inject(TRANSLATOR);
}

describe('createTranslatorSignals', () => {
  beforeAll(() => {
    getTestBed().initTestEnvironment(BrowserTestingModule, platformBrowserTesting());
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('updates a TestBed fixture after locale changes without remounting', () => {
    const i18n = createTestI18n({message: 'Hello'}, 'en');

    TestBed.configureTestingModule({
      imports: [ProbeComponent],
      providers: [{provide: TRANSLATOR, useFactory: () => createTranslatorSignals(i18n, inject(DestroyRef))}],
    });

    const fixture = TestBed.createComponent(ProbeComponent);

    fixture.detectChanges();

    const root = fixture.nativeElement as HTMLElement;
    const node = root.firstElementChild as HTMLElement;

    expect(node.textContent).toBe('Hello');
    i18n.setLocale('ru', {message: 'Привет'});
    fixture.detectChanges();

    expect(root.firstElementChild).toBe(node);
    expect(node.textContent).toBe('Привет');
    fixture.destroy();
  });

  it.each(
    [
      ['formatDuration', DurationProbeComponent, '27 minutes, 52 seconds', '27 минут 52 секунды'],
      ['formatBytes', BytesProbeComponent, '1.5 kB', '1,5 кБ'],
      ['formatSpeed', SpeedProbeComponent, '1.5 Kb/s', '1,5 кбит/с'],
    ] as const,
  )('re-renders %s after a locale change', (_name, probe, before, after) => {
    const i18n = createTestI18n({}, 'en');

    TestBed.configureTestingModule({
      imports: [probe],
      providers: [{provide: TRANSLATOR, useFactory: () => createTranslatorSignals(i18n, inject(DestroyRef))}],
    });

    const fixture = TestBed.createComponent<{translator: Translator}>(probe);

    fixture.detectChanges();

    const node = (fixture.nativeElement as HTMLElement).firstElementChild as HTMLElement;

    expect(node.textContent).toBe(before);
    i18n.setLocale('ru', {});
    fixture.detectChanges();

    expect(node.textContent).toBe(after);
    fixture.destroy();
  });
});
