import {readFileSync} from 'node:fs';
import {DestroyRef, inject, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {createTranslatorSignals} from '@mndw/sdk/angular';
import {createTestI18n} from '@mndw/sdk/testing';
import {defineMndwUi} from '@mndw/ui';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {LOAD_THRESHOLDS_KEY, LoadThresholdsStore} from '../../services/load-thresholds.store';
import {RSSI_THRESHOLDS_KEY, RssiThresholdsStore} from '../../services/rssi-thresholds.store';
import {FakePluginStorage} from '../../test-support/plugin-storage.fake';
import {SHARED_PLUGIN_STORAGE, TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import {MapSettingsDialogComponent} from './map-settings-dialog.component';

const template = readFileSync('src/components/map-settings-dialog/map-settings-dialog.component.html', 'utf8');
const styles = readFileSync('src/components/map-settings-dialog/map-settings-dialog.component.scss', 'utf8');
const ICON_SPRITE_URL = '/assets/test-icons.svg';

describe('MapSettingsDialogComponent', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();
    defineMndwUi({iconSpriteUrl: ICON_SPRITE_URL});
    await resolveComponentResources((url: string) => {
      if (url.endsWith('map-settings-dialog.component.html')) {
        return Promise.resolve(template);
      }

      if (url.endsWith('map-settings-dialog.component.scss')) {
        return Promise.resolve(styles);
      }

      throw new Error(`resource URL: ${url}`);
    });

    const i18n = createTestI18n(enCatalog);

    await TestBed.configureTestingModule({
      imports: [MapSettingsDialogComponent],
      providers: [
        RssiThresholdsStore,
        LoadThresholdsStore,
        {provide: SHARED_PLUGIN_STORAGE, useValue: new FakePluginStorage()},
        {
          provide: TRANSLATOR,
          useFactory: () => createTranslatorSignals(i18n, inject(DestroyRef)),
        },
      ],
    }).compileComponents();
  });

  function create(): {
    fixture: ReturnType<typeof TestBed.createComponent<MapSettingsDialogComponent>>;
    element: HTMLElement;
  } {
    const fixture = TestBed.createComponent(MapSettingsDialogComponent);

    fixture.detectChanges();

    return {fixture, element: fixture.nativeElement as HTMLElement};
  }

  function switchControl(element: HTMLElement, field: string): HTMLElement & {checked: boolean} {
    const control = element.querySelector<HTMLElement & {checked: boolean}>(`mndw-switch[data-field="${field}"]`);

    if (control === null) {
      throw new Error(`switch ${field} missing`);
    }

    return control;
  }

  it('starts with speed shown, load hidden, and only the load fields hidden', () => {
    const {element} = create();

    expect(switchControl(element, 'show-speed').checked).toBe(true);
    expect(switchControl(element, 'show-load').checked).toBe(false);
    expect(element.querySelector('[data-field="rssi-good"]')).not.toBeNull();
    expect(element.querySelector('[data-field="rssi-fair"]')).not.toBeNull();
    expect(element.querySelector('[data-field="load-threshold"]')).toBeNull();
    expect(element.querySelector('[data-field="load-interval"]')).toBeNull();
    expect(element.querySelector('[data-field="band-mode"]')).toBeNull();
  });

  it('shows the load fields when the load switch turns on', async () => {
    const {fixture, element} = create();
    const store = TestBed.inject(LoadThresholdsStore);

    switchControl(element, 'show-load').click();
    fixture.detectChanges();

    expect(store.settings().showLoad).toBe(true);
    expect(element.querySelector<HTMLElement & {value: string}>('[data-field="load-threshold"]')?.value).toBe('70');
    expect(element.querySelector<HTMLElement & {value: string}>('[data-field="load-interval"]')?.value).toBe('3');
    expect(element.querySelector<HTMLElement & {value: string}>('[data-field="band-mode"]')?.value).toBe('higher');
    // A row of two long Russian labels is wider than a phone; the grid layout wraps them inside the dialog.
    expect(element.querySelector('[data-field="band-mode"]')?.getAttribute('layout')).toBe('grid');

    // The field's visible label is the control's accessible name; a `label` on the control would hide it.
    const bandMode = element.querySelector<HTMLElement>('[data-field="band-mode"]');

    await element.querySelector<HTMLElement & {updateComplete: Promise<boolean>}>(
      'mndw-field:has([data-field="band-mode"])',
    )?.updateComplete;

    const label = element.querySelector<HTMLLabelElement>('mndw-field:has([data-field="band-mode"]) > label');

    expect(bandMode?.hasAttribute('label')).toBe(false);
    expect(label?.hidden).toBe(false);
    expect(label?.textContent).toContain('Bands on the map');
    expect(label?.htmlFor).toBe(bandMode?.id);
    expect(bandMode?.id).not.toBe('');

    element.querySelector<HTMLElement>('mndw-segment[value="each"]')?.dispatchEvent(
      new MouseEvent('click', {bubbles: true}),
    );
    fixture.detectChanges();

    expect(store.settings().bandMode).toBe('each');
    expect(element.querySelector<HTMLElement & {value: string}>('[data-field="band-mode"]')?.value).toBe('each');

    switchControl(element, 'show-speed').click();
    fixture.detectChanges();

    expect(store.settings().showSpeed).toBe(false);
  });

  it('colors the quality words like the map links and keeps the input names', async () => {
    const {element} = create();

    element.style.setProperty('--mndw-text', 'rgb(1, 2, 3)');
    element.style.setProperty('--mndw-success', 'rgb(4, 5, 6)');
    element.style.setProperty('--mndw-warning', 'rgb(7, 8, 9)');

    const good = element.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>('[data-field="rssi-good"]');
    const fair = element.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>('[data-field="rssi-fair"]');

    await good?.updateComplete;
    await fair?.updateComplete;

    const goodLabel = element.querySelector<HTMLLabelElement>('label[for="mws-rssi-good"]');
    const fairLabel = element.querySelector<HTMLLabelElement>('label[for="mws-rssi-fair"]');
    const goodWord = goodLabel?.querySelector<HTMLElement>('.map-settings-quality-good');
    const fairWord = fairLabel?.querySelector<HTMLElement>('.map-settings-quality-fair');

    if (goodLabel === null || fairLabel === null || goodWord === null || fairWord === null) {
      throw new Error('missing RSSI labels');
    }

    expect(goodLabel.textContent).toBe('Good, dBm');
    expect(fairLabel.textContent).toBe('Fair, dBm');
    expect(goodWord.textContent).toBe('Good');
    expect(fairWord.textContent).toBe('Fair');
    expect(getComputedStyle(goodLabel).color).toBe('rgb(1, 2, 3)');
    expect(getComputedStyle(fairLabel).color).toBe('rgb(1, 2, 3)');
    expect(getComputedStyle(goodWord).color).toBe('rgb(4, 5, 6)');
    expect(getComputedStyle(fairWord).color).toBe('rgb(7, 8, 9)');
    expect(good?.shadowRoot?.querySelector('input')?.getAttribute('aria-label')).toBe('Good, dBm');
    expect(fair?.shadowRoot?.querySelector('input')?.getAttribute('aria-label')).toBe('Fair, dBm');
  });

  it('validates the link colors and saves only a valid pair immediately', () => {
    const {fixture, element} = create();
    const store = TestBed.inject(RssiThresholdsStore);
    const good = element.querySelector<HTMLElement & {value: string}>('[data-field="rssi-good"]');
    const fair = element.querySelector<HTMLElement & {value: string}>('[data-field="rssi-fair"]');
    const goodField = good?.closest<HTMLElement & {error: string}>('mndw-field');

    expect(good?.value).toBe('-55');
    expect(fair?.value).toBe('-70');

    if (good !== null) {
      good.value = '-10';

      good.dispatchEvent(new Event('input', {bubbles: true}));
    }

    fixture.detectChanges();

    expect(goodField?.error).toBe('Enter a whole number from −100 to −20.');
    expect(store.thresholds()).toEqual({good: -55, fair: -70});

    if (good !== null) {
      good.value = '-50';

      good.dispatchEvent(new Event('input', {bubbles: true}));
    }

    if (fair !== null) {
      fair.value = '-75';

      fair.dispatchEvent(new Event('input', {bubbles: true}));
    }

    fixture.detectChanges();

    expect(store.thresholds()).toEqual({good: -50, fair: -75});
  });

  it('validates the load fields and saves valid ones immediately', () => {
    const {fixture, element} = create();
    const store = TestBed.inject(LoadThresholdsStore);

    switchControl(element, 'show-load').click();
    fixture.detectChanges();

    const threshold = element.querySelector<HTMLElement & {value: string}>('[data-field="load-threshold"]');
    const interval = element.querySelector<HTMLElement & {value: string}>('[data-field="load-interval"]');

    expect(threshold?.closest('.mndw-subfields')?.getAttribute('aria-label')).toBe('Show Wi-Fi load');

    if (threshold !== null) {
      threshold.value = '0';

      threshold.dispatchEvent(new Event('input', {bubbles: true}));
    }

    fixture.detectChanges();

    expect(threshold?.closest<HTMLElement & {error: string}>('mndw-field')?.error)
      .toBe('Enter a whole number from 1 to 99.');
    expect(store.settings().threshold).toBe(70);

    if (threshold !== null) {
      threshold.value = '85';

      threshold.dispatchEvent(new Event('input', {bubbles: true}));
    }

    if (interval !== null) {
      interval.value = '10';

      interval.dispatchEvent(new Event('change', {bubbles: true}));
    }

    fixture.detectChanges();

    expect(store.settings()).toMatchObject({threshold: 85, intervalMinutes: 10, showLoad: true});
  });

  it('fills the drafts when the first read ends unless the person edited them', async () => {
    const storage = new FakePluginStorage({
      values: {
        [RSSI_THRESHOLDS_KEY]: JSON.stringify({version: 1, thresholds: {good: -50, fair: -75}}),
        [LOAD_THRESHOLDS_KEY]: JSON.stringify({
          version: 3,
          settings: {showSpeed: false, showLoad: true, threshold: 85, intervalMinutes: 10, bandMode: 'each'},
        }),
      },
    });

    TestBed.overrideProvider(SHARED_PLUGIN_STORAGE, {useValue: storage});

    const {fixture, element} = create();
    const thresholds = TestBed.inject(RssiThresholdsStore);
    const settings = TestBed.inject(LoadThresholdsStore);
    const loading = Promise.all([thresholds.load(), settings.load()]);
    const good = element.querySelector<HTMLElement & {value: string}>('[data-field="rssi-good"]');

    if (good !== null) {
      good.value = '-1';

      good.dispatchEvent(new Event('input', {bubbles: true}));
    }

    switchControl(element, 'show-load').click();
    fixture.detectChanges();

    const threshold = element.querySelector<HTMLElement & {value: string}>('[data-field="load-threshold"]');

    if (threshold !== null) {
      threshold.value = '0';

      threshold.dispatchEvent(new Event('input', {bubbles: true}));
    }

    await loading;
    fixture.detectChanges();

    expect(good?.value).toBe('-1');
    expect(element.querySelector<HTMLElement & {value: string}>('[data-field="rssi-fair"]')?.value).toBe('-75');
    expect(threshold?.value).toBe('0');
    expect(element.querySelector<HTMLElement & {value: string}>('[data-field="load-interval"]')?.value).toBe('10');
  });

  it('emits close from its close button', () => {
    const {fixture, element} = create();
    const closed = vi.fn();

    fixture.componentInstance.closeDialogEvent.subscribe(closed);
    element.querySelector<HTMLElement>('[data-action="close"]')?.click();

    expect(closed).toHaveBeenCalledOnce();
  });
});
