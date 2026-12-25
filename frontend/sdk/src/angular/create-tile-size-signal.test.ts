// @vitest-environment happy-dom

import 'zone.js';
import '@angular/compiler';
import {Component, DestroyRef, InjectionToken, inject} from '@angular/core';
import {TestBed, getTestBed} from '@angular/core/testing';
import {BrowserTestingModule, platformBrowserTesting} from '@angular/platform-browser/testing';
import {afterEach, beforeAll, describe, expect, it} from 'vitest';
import {createTestPluginContext} from '../testing/plugin-context.js';
import type {WidgetTile} from '../tile.js';
import {createTileSizeSignal} from './create-tile-size-signal.js';

const TILE = new InjectionToken<WidgetTile>('TEST_TILE');

@Component({
  standalone: true,
  template: '',
})
class ProbeComponent {
  public readonly size = createTileSizeSignal(inject(TILE), inject(DestroyRef));
}

describe('createTileSizeSignal', () => {
  beforeAll(() => {
    getTestBed().initTestEnvironment(BrowserTestingModule, platformBrowserTesting());
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('follows fixture size changes and stops when its DestroyRef is destroyed', () => {
    const pluginFixture = createTestPluginContext();

    TestBed.configureTestingModule({
      imports: [ProbeComponent],
      providers: [{provide: TILE, useValue: pluginFixture.context.tile}],
    });

    const componentFixture = TestBed.createComponent(ProbeComponent);
    const size = componentFixture.componentInstance.size;

    expect(size().widthClass).toBe('medium');
    pluginFixture.setTileSize({width: 350});
    expect(size().widthClass).toBe('narrow');
    componentFixture.destroy();
    pluginFixture.setTileSize({width: 600});
    expect(size().widthClass).toBe('narrow');

    pluginFixture.unmount();
  });
});
