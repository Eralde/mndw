import {readFileSync} from 'node:fs';
import {
  DestroyRef,
  type WritableSignal,
  inject,
  signal,
  ɵresolveComponentResources as resolveComponentResources,
} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import type {HostNavigation, OverlayCloseEvent, OverlayLayer, OverlayService} from '@mndw/sdk';
import {createTranslatorSignals} from '@mndw/sdk/angular';
import {createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  type ExtraFeaturesAvailability,
  type ExtraFeaturesPresentation,
  type ExtraFeaturesSetupReason,
  MwsDataService,
} from '../services/mws-data.service';
import {HOST_NAVIGATION, OVERLAY, TRANSLATOR} from '../tokens';
import enCatalog from '../../i18n/en.json';
import template from './extra-features-badge.component.html?raw';
import styles from './extra-features-badge.component.scss?raw';
import {ExtraFeaturesBadgeComponent} from './extra-features-badge.component';

interface BadgeData {
  readonly extraFeaturesAvailability: WritableSignal<ExtraFeaturesAvailability>;
  readonly extraFeaturesPresentation: WritableSignal<ExtraFeaturesPresentation>;
  readonly extraFeaturesSetupReasons: WritableSignal<ExtraFeaturesSetupReason[]>;
}

let testI18n = createTestI18n(enCatalog);

function fakeData(): BadgeData {
  return {
    extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active'),
    extraFeaturesPresentation: signal<ExtraFeaturesPresentation>('active'),
    extraFeaturesSetupReasons: signal<ExtraFeaturesSetupReason[]>([]),
  };
}

function render(data: BadgeData): ReturnType<typeof TestBed.createComponent<ExtraFeaturesBadgeComponent>> {
  TestBed.overrideProvider(MwsDataService, {useValue: data as unknown as MwsDataService});

  return TestBed.createComponent(ExtraFeaturesBadgeComponent);
}

describe('ExtraFeaturesBadgeComponent', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();

    testI18n = createTestI18n(enCatalog);

    await resolveComponentResources((url: string) => {
      if (url.endsWith('extra-features-badge.component.html')) {
        return Promise.resolve(template);
      }

      if (url.endsWith('extra-features-badge.component.scss')) {
        return Promise.resolve(styles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    TestBed.configureTestingModule({
      imports: [ExtraFeaturesBadgeComponent],
      providers: [
        {
          provide: HOST_NAVIGATION,
          useValue: {href: () => undefined, navigate: () => false} satisfies HostNavigation,
        },
        {provide: OVERLAY, useValue: {createLayer: vi.fn(), open: vi.fn(), closeAll: vi.fn()}},
        {
          provide: TRANSLATOR,
          useFactory: () => createTranslatorSignals(testI18n, inject(DestroyRef)),
        },
      ],
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it.each(
    [
      ['checking', 'Checking extra features…', 'extra-features-badge--info'],
      ['active', 'Extra features active', 'extra-features-badge--success'],
      ['starting', 'Extra features starting…', 'extra-features-badge--info'],
      ['unavailable', 'Extra features unavailable', 'extra-features-badge--neutral'],
      ['limited', 'Extra features temporarily unavailable', 'extra-features-badge--neutral'],
      ['blocked', 'Extra features need access', 'extra-features-badge--neutral'],
      ['incompatible', 'Extra features need an update', 'extra-features-badge--warning'],
    ] as const,
  )('renders %s badge text and semantic tone', (state, text, tone) => {
    const data = fakeData();

    data.extraFeaturesPresentation.set(state);

    const fixture = render(data);

    fixture.detectChanges();

    const badge = fixture.nativeElement.querySelector<HTMLButtonElement>('.extra-features-badge');

    expect(badge?.textContent).toContain(text);
    expect(badge?.querySelector('.extra-features-text')?.textContent).toBe(text);
    expect(badge?.getAttribute('aria-label')).toBe(text);
    expect(badge?.classList.contains(tone)).toBe(true);
    expect(badge?.getAttribute('aria-expanded')).toBe('false');
  });

  it('hides the text on a phone and keeps a touch area around the icon', () => {
    // The test runner drops component styles, so the file itself is read.
    const source = readFileSync('src/app/extra-features-badge.component.scss', 'utf8');
    const phoneRules = /@media \(max-width: 40rem\) \{([\s\S]*)\}\s*$/.exec(source)?.[1] ?? '';

    expect(phoneRules).toMatch(/\.extra-features-text \{\s*display: none;/);
    expect(phoneRules).toMatch(/&::after \{[^}]*width: max\(var\(--mndw-target-min\), 100%\);/);
    expect(phoneRules).toMatch(/&::after \{[^}]*height: max\(var\(--mndw-target-min\), 100%\);/);
  });

  it('opens against the badge, updates from immediate truth, and closes on dismissal or destroy', async () => {
    let resolveClosed: (event: OverlayCloseEvent) => void = () => undefined;
    const closed = new Promise<OverlayCloseEvent>((resolve) => {
      resolveClosed = resolve;
    });
    const contentElement = document.createElement('div');
    const layer = {
      hostElement: document.createElement('div'),
      contentElement,
      isOpen: true,
      state: 'open',
      signal: new AbortController().signal,
      closed,
      close: vi.fn(),
      setCleanup: vi.fn(),
      markReady: vi.fn(),
      update: vi.fn(),
      onClose: vi.fn(() => () => undefined),
    } as unknown as OverlayLayer;
    const secondClose = vi.fn();
    const secondLayer = {
      ...layer,
      closed: new Promise<OverlayCloseEvent>(() => undefined),
      close: secondClose,
    } as unknown as OverlayLayer;
    let layerNumber = 0;
    const overlay = {
      createLayer: vi.fn(() => {
        layerNumber += 1;

        return layerNumber === 1 ? layer : secondLayer;
      }),
      open: vi.fn(),
      closeAll: vi.fn(),
    };

    TestBed.overrideProvider(OVERLAY, {useValue: overlay as unknown as OverlayService});

    const data = fakeData();
    const fixture = render(data);

    fixture.detectChanges();

    const badge = fixture.nativeElement.querySelector<HTMLButtonElement>('.extra-features-badge');

    badge?.click();
    fixture.detectChanges();
    expect(overlay.createLayer).toHaveBeenCalledWith(expect.objectContaining({anchor: {element: badge}}));
    expect(badge?.getAttribute('aria-expanded')).toBe('true');

    data.extraFeaturesAvailability.set('limited');
    fixture.detectChanges();
    expect(contentElement.textContent).toContain('Features are temporarily unreachable');

    resolveClosed({reason: 'escape'});
    await Promise.resolve();
    fixture.detectChanges();
    expect(badge?.getAttribute('aria-expanded')).toBe('false');

    badge?.click();
    fixture.destroy();
    expect(secondClose).toHaveBeenCalledOnce();
  });
});
