import '@angular/compiler';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import type {NetworkInterface} from '../../types/rci.types.js';
import {afterEach, describe, expect, it} from 'vitest';
import {SettingsDialogComponent} from './settings-dialog.component.js';
import settingsDialogStyles from './settings-dialog.component.scss?raw';
import settingsDialogTemplate from './settings-dialog.component.html?raw';
import {TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';

const interfaces: NetworkInterface[] = [
  {id: 'eth0', description: 'LAN'},
  {id: 'eth1', description: 'WAN'},
];

function queryElement<T extends Element>(root: Element, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (element === null) {
    throw new Error(`Missing element: ${selector}`);
  }

  return element;
}

type MndwSliderHost = HTMLElement & {
  value: number;
  valueFormatter: (value: number) => string;
  updateComplete: Promise<unknown>;
};

async function createFixture(
  selectedInterface: string,
  refresh: number,
  locale = 'en',
): Promise<ComponentFixture<SettingsDialogComponent>> {
  await resolveComponentResources((url: string) => {
    if (url.endsWith('settings-dialog.component.html')) {
      return Promise.resolve(settingsDialogTemplate);
    }

    if (url.endsWith('settings-dialog.component.scss')) {
      return Promise.resolve(settingsDialogStyles);
    }

    throw new Error(`resource URL: ${url}`);
  });
  await TestBed.configureTestingModule({
    imports: [SettingsDialogComponent],
    providers: [{provide: TRANSLATOR, useValue: createTestI18n(locale === 'en' ? enCatalog : {}, locale)}],
  }).compileComponents();

  const fixture = TestBed.createComponent(SettingsDialogComponent);

  fixture.componentRef.setInput('interfaces', interfaces);
  fixture.componentRef.setInput('selectedInterface', selectedInterface);
  fixture.componentRef.setInput('refresh', refresh);
  fixture.detectChanges();

  return fixture;
}

afterEach(() => {
  TestBed.resetTestingModule();
});

describe('SettingsDialogComponent', () => {
  it('matches its scoped selectors when the overlay mounts the form outside the widget root', async () => {
    // The host overlay mounts the form into its own shell body, so the widget
    // root is not an ancestor; the form root carries the plugin class itself.
    const fixture = await createFixture('eth1', 2500);

    expect(fixture.nativeElement.closest('.tx-rx-chart-widget')).toBeNull();
    expect(fixture.nativeElement.querySelector('.tx-rx-chart-widget.settings-dialog__form')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.tx-rx-chart-widget .settings-dialog__actions')).not.toBeNull();
  });

  it('renders the shared select with the current interface', async () => {
    const fixture = await createFixture('eth1', 2500);

    fixture.detectChanges();

    const select = queryElement<HTMLElement>(fixture.nativeElement, 'mndw-select');

    expect((select as unknown as {value: string}).value).toBe('eth1');
    expect(select.querySelectorAll('mndw-option')).toHaveLength(2);
  });

  it('emits the chosen interface', async () => {
    const fixture = await createFixture('eth0', 3000);
    const emitted: string[] = [];

    fixture.componentInstance.interfaceChange.subscribe((value: string) => emitted.push(value));

    const select = queryElement<HTMLElement & {value: string}>(fixture.nativeElement, 'mndw-select');

    select.value = 'eth1';

    select.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();

    expect(emitted).toEqual(['eth1']);
  });

  it('renders a range slider with the requested bounds and current value', async () => {
    const fixture = await createFixture('', 2500);

    fixture.detectChanges();

    const slider = queryElement<MndwSliderHost>(fixture.nativeElement, 'mndw-slider');

    await slider.updateComplete;

    expect(slider.getAttribute('min')).toBe('1');
    expect(slider.getAttribute('max')).toBe('5');
    expect(slider.getAttribute('step')).toBe('0.5');
    expect(slider.value).toBe(2.5);
    expect(slider.valueFormatter(slider.value)).toBe('2.5 seconds');
    expect(slider.getAttribute('aria-valuetext')).toBe('2.5 seconds');
    expect(slider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('2.5 seconds');
  });

  it('writes the refresh interval with the unit of the host language', async () => {
    const fixture = await createFixture('', 2500, 'ru');
    const slider = queryElement<MndwSliderHost>(fixture.nativeElement, 'mndw-slider');

    expect(slider.valueFormatter(2.5)).toBe('2,5 секунды');
    expect(slider.valueFormatter(1)).toBe('1 секунда');
    expect(slider.valueFormatter(5)).toBe('5 секунд');
  });

  it('emits slider values as milliseconds', async () => {
    const fixture = await createFixture('', 3000);
    let emitted = 0;

    fixture.componentInstance.refreshChange.subscribe((value: number) => emitted = value);
    fixture.detectChanges();

    const slider = queryElement<MndwSliderHost>(fixture.nativeElement, 'mndw-slider');

    slider.value = 4.5;

    slider.dispatchEvent(new Event('input', {bubbles: true}));

    expect(emitted).toBe(4500);
  });

  it('updates displayed refresh seconds while the slider moves', async () => {
    const fixture = await createFixture('', 3000);
    const slider = queryElement<MndwSliderHost>(fixture.nativeElement, 'mndw-slider');

    slider.value = 4.5;

    slider.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
    await slider.updateComplete;

    expect(slider.value).toBe(4.5);
    expect(slider.valueFormatter(slider.value)).toBe('4.5 seconds');
    expect(slider.getAttribute('aria-valuetext')).toBe('4.5 seconds');
    expect(slider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('4.5 seconds');
  });
});
