import '@angular/compiler';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it} from 'vitest';
import type {ClientDetails} from '../../client-details-source';
import type {MwsClient, MwsNode} from '../../domain/mws/mws.types';
import {TRANSLATOR} from '../../tokens';
import template from './client-drawer.component.html?raw';
import styles from './client-drawer.component.scss?raw';
import {ClientDrawerComponent} from './client-drawer.component';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

let testI18n: TestI18n;

function makeDetails(connected: boolean): ClientDetails {
  const client: MwsClient = {
    mac: '02:7d:4a:91:c3:43',
    name: 'Phone Anna',
    ip: '192.168.1.23',
    uptime: 1483,
    lastSeen: 12,
    wired: false,
    active: true,
  };
  const node: MwsNode = {
    id: 'node-1',
    cid: null,
    name: 'Buddy 6 kitchen',
    model: null,
    ip: null,
    mac: '02:7d:4a:91:c3:10',
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [client],
    dualBand: false,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
  };

  return {client, node, connected};
}

describe('ClientDrawerComponent', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();
    testI18n = createTestI18n(enCatalog);
    await resolveComponentResources((url: string) => {
      if (url.endsWith('client-drawer.component.html')) {
        return Promise.resolve(template);
      }

      if (url.endsWith('client-drawer.component.scss')) {
        return Promise.resolve(styles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [ClientDrawerComponent],
      providers: [{provide: TRANSLATOR, useValue: testI18n}],
    }).compileComponents();
  });

  it('shows the read-only device details and full link label', () => {
    const fixture = TestBed.createComponent(ClientDrawerComponent);

    fixture.componentRef.setInput('details', makeDetails(true));
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const text = element.textContent ?? '';
    const lastSeenDuration = testI18n.formatDuration(12, {style: 'short', maxUnits: 2});

    expect(text).toContain('Phone Anna');
    expect(text).toContain('Connected');
    expect(text).toContain('02:7d:4a:91:c3:43');
    expect(text).toContain('192.168.1.23');
    expect(text).toContain('Buddy 6 kitchen');
    expect(text).toContain('Wireless');
    expect(text).toContain(testI18n.formatDuration(1483, {style: 'short', maxUnits: 2}));
    expect(text).toContain(`${lastSeenDuration} ago`);
    expect(element.querySelectorAll('input, button, mndw-input, mndw-button')).toHaveLength(0);
  });

  it('keeps the last details visible and shows the disconnected state', () => {
    const fixture = TestBed.createComponent(ClientDrawerComponent);

    fixture.componentRef.setInput('details', makeDetails(false));
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('.client-state')?.textContent).toContain('not connected now');
    expect(element.querySelector('.client-state')?.classList.contains('disconnected')).toBe(true);
    expect(element.textContent).toContain('Phone Anna');
    expect(element.textContent).toContain('Buddy 6 kitchen');
    expect(element.textContent).toContain('192.168.1.23');
  });

  it('uses the owner wording for both Russian connection states', () => {
    const fixture = TestBed.createComponent(ClientDrawerComponent);

    fixture.componentRef.setInput('details', makeDetails(true));
    testI18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.client-state')?.textContent).toContain('подключён');

    fixture.componentRef.setInput('details', makeDetails(false));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.client-state')?.textContent).toContain('сейчас не подключён');
  });
});
