// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {type App as VueApp, createApp} from 'vue';
import {type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import TemperatureLegend, {type LegendItem} from './TemperatureLegend.vue';

let host: HTMLElement;
let app: VueApp | null = null;
let fixture: TestPluginContext | null = null;

const mountLegend = (items: readonly LegendItem[], catalog: Record<string, string> = enCatalog): void => {
  host = document.createElement('div');

  document.body.append(host);

  fixture = createTestPluginContext({i18n: createTestI18n(catalog)});
  app = createApp(TemperatureLegend, {items});

  app.provide('mndw:plugin-i18n', fixture.context.i18n);
  app.mount(host);
};

afterEach(() => {
  app?.unmount();

  app = null;

  fixture?.unmount();

  fixture = null;

  host?.remove();
});

const items: LegendItem[] = [
  {id: 'cpu', label: 'CPU', color: 'accent', value: '48°C', outdated: false},
  {id: 'wifi5', label: 'Wi-Fi 5 GHz', color: 'warning', value: '—', outdated: true},
];

describe('TemperatureLegend', () => {
  it('reads each item as text, with the swatch hidden from assistive technology', () => {
    mountLegend(items);

    const entries = [...host.querySelectorAll('ul > li')];

    expect(entries.map((entry) => entry.textContent?.replace(/\s+/gu, ' ').trim())).toEqual([
      'CPU 48°C',
      'Wi-Fi 5 GHz — outdated',
    ]);
    expect(host.querySelectorAll('.legend__swatch[aria-hidden="true"]')).toHaveLength(2);
    expect(host.querySelector('.legend__swatch--warning')).not.toBeNull();
  });

  it('writes the outdated word in Russian', () => {
    mountLegend(items, ruCatalog);

    expect(host.querySelectorAll('li')[1]?.textContent).toContain('устарело');
  });
});
