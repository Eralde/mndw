import '@angular/compiler';
import {readFileSync} from 'node:fs';
import {DestroyRef, inject, signal, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {createTranslatorSignals} from '@mndw/sdk/angular';
import {createTestI18n} from '@mndw/sdk/testing';
import {defineMndwUi} from '@mndw/ui';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {normalizeMembers} from '../../api/normalize';
import type {NodeLoadResult} from '../../domain/mws/airtime-load';
import {buildMap} from '../../domain/mws/map-builder';
import type {ControllerInfo, MwsNode} from '../../domain/mws/mws.types';
import type {NodeAlertsById} from '../../domain/mws/node-alerts-map';
import {loadFixture} from '../../fixtures/load';
import {LoadThresholdsStore} from '../../services/load-thresholds.store';
import {NodeLoadService} from '../../services/node-load.service';
import {RssiThresholdsStore} from '../../services/rssi-thresholds.store';
import {FakePluginStorage} from '../../test-support/plugin-storage.fake';
import {OVERLAY, SHARED_PLUGIN_STORAGE, TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import {nodeBodyHeight} from './graph-rendering';
import {MwsGraphComponent} from './mws-graph.component';

const graphStyles = readFileSync('src/components/mws-graph/mws-graph.component.scss', 'utf8');
const ICON_SPRITE_URL = '/assets/test-icons.svg';
const NO_LOAD: NodeLoadResult = {
  wifi24: {kind: 'no-data'},
  wifi5: {kind: 'no-data'},
  worst: {kind: 'no-data'},
  highlighted: false,
};
const CONTROLLER: ControllerInfo = {
  mac: '02:7d:4a:91:c3:10',
  ip: null,
  name: 'Router',
  model: 'Hopper (KN-3811)',
  firmware: '5.2 Alpha 1',
  interfaceUptime: null,
  isOnline: true,
};

const fixtureRoots = (): MwsNode[] => buildMap(normalizeMembers(loadFixture('show-mws-member.json')), [], CONTROLLER);

describe('MwsGraphComponent alert mark', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();
    defineMndwUi({iconSpriteUrl: ICON_SPRITE_URL});
    await resolveComponentResources((url: string) => {
      if (url.endsWith('mws-graph.component.scss')) {
        return Promise.resolve(graphStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [MwsGraphComponent],
      providers: [
        RssiThresholdsStore,
        LoadThresholdsStore,
        {
          provide: NodeLoadService,
          useValue: {results: signal(new Map()), forNode: (): NodeLoadResult => NO_LOAD},
        },
        {provide: OVERLAY, useValue: {open: vi.fn(), closeAll: vi.fn()}},
        {provide: SHARED_PLUGIN_STORAGE, useValue: new FakePluginStorage()},
        {
          provide: TRANSLATOR,
          useFactory: () => createTranslatorSignals(createTestI18n(enCatalog), inject(DestroyRef)),
        },
      ],
    }).compileComponents();
  });

  function render(
    roots: MwsNode[],
    alerts?: NodeAlertsById,
  ): ReturnType<typeof TestBed.createComponent<MwsGraphComponent>> {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);

    if (alerts !== undefined) {
      fixture.componentRef.setInput('alerts', alerts);
    }

    fixture.detectChanges();

    return fixture;
  }

  const extenderOf = (roots: MwsNode[]): MwsNode => {
    const extender = roots[0]?.children[0]?.node;

    if (extender === undefined) {
      throw new Error('fixture roots missing an extender');
    }

    return extender;
  };
  const nodeOf = (fixture: {nativeElement: HTMLElement}, id: string): SVGGElement =>
    fixture.nativeElement.querySelector(`g.node[data-node-id="${id}"]`) as SVGGElement;
  const alertIcons = (node: SVGGElement): SVGSVGElement[] => [
    ...node.querySelectorAll<SVGSVGElement>('svg.node-icon[data-icon="circle-alert"]'),
  ];

  it('marks a node that has alerts, with a label and no text on the map', () => {
    const roots = fixtureRoots();
    const extender = extenderOf(roots);
    const fixture = render(roots, new Map([[extender.id, [{kind: 'no-wpa3', message: null}]]]));
    const icons = alertIcons(nodeOf(fixture, extender.id));

    expect(icons).toHaveLength(1);
    expect(icons[0]?.querySelector('title')?.textContent).toBe('Has alerts');
    expect(icons[0]?.style.color).toBe('var(--mndw-warning)');
    expect(icons[0]?.querySelector('use')?.getAttribute('href')).toBe(`${ICON_SPRITE_URL}#mndw-icon-circle-alert`);
    expect(nodeOf(fixture, extender.id).textContent).not.toContain('WPA3');
  });

  it('marks only the nodes that have alerts', () => {
    const roots = fixtureRoots();
    const extender = extenderOf(roots);
    const fixture = render(roots, new Map([[extender.id, [{kind: 'deleting', message: null}]]]));

    expect(fixture.nativeElement.querySelectorAll('svg.node-icon[data-icon="circle-alert"]')).toHaveLength(1);
    expect(alertIcons(nodeOf(fixture, roots[0]?.id ?? ''))).toHaveLength(0);
  });

  it('has no mark by default', () => {
    expect(render(fixtureRoots()).nativeElement.querySelector('svg.node-icon[data-icon="circle-alert"]')).toBeNull();
  });

  it('puts the mark under the update icon and grows the card for it', () => {
    const roots = fixtureRoots();
    const extender = extenderOf(roots);

    extender.fw = '1.0';
    extender.fwAvailable = '2.0';

    const fixture = render(roots, new Map([[extender.id, [{kind: 'no-owe', message: null}]]]));
    const node = nodeOf(fixture, extender.id);
    const icons = [...node.querySelectorAll<SVGSVGElement>('svg.node-icon')];

    expect(icons.map((icon) => icon.getAttribute('data-icon'))).toEqual(['circle-arrow-up', 'circle-alert']);
    expect(icons.map((icon) => icon.getAttribute('y'))).toEqual(['-22', '-6']);
    expect(Number(node.querySelector('rect.node-body')?.getAttribute('height'))).toBeGreaterThanOrEqual(
      nodeBodyHeight(false, 0, 2),
    );
  });

  it('mentions the alerts in the accessible name of the node', () => {
    const roots = fixtureRoots();
    const extender = extenderOf(roots);
    const withAlerts = render(roots, new Map([[extender.id, [{kind: 'no-owe', message: null}]]]));

    expect(nodeOf(withAlerts, extender.id).getAttribute('aria-label')).toContain('Has alerts');
  });

  it('draws the mark when the alerts arrive after the nodes', () => {
    const roots = fixtureRoots();
    const extender = extenderOf(roots);
    const fixture = render(roots, new Map());

    expect(alertIcons(nodeOf(fixture, extender.id))).toHaveLength(0);

    fixture.componentRef.setInput('alerts', new Map([[extender.id, [{kind: 'no-owe', message: null}]]]));
    fixture.detectChanges();

    expect(alertIcons(nodeOf(fixture, extender.id))).toHaveLength(1);
  });
});
