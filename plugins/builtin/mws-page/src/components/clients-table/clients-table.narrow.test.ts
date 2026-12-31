import {ApplicationRef, signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {type ClientZones, ClientZonesStore} from '../../services/client-zones.store';
import {dropFocusOnMove, testClient, testNode} from '../../test-support/entry-card-test-support';
import {TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import {MwsClientsTableComponent} from './clients-table.component';

type Fixture = ReturnType<typeof TestBed.createComponent<MwsClientsTableComponent>>;
type Field = HTMLElement & {value: string};

function roots(): MwsNode[] {
  return [
    {
      ...testNode(
        'a',
        'Kitchen',
        {
          clients: [
            testClient('02:00:00:00:00:01', 'Beta', {ip: '10.0.0.2', connection: 'wired'}),
            testClient('02:00:00:00:00:02', 'Alpha', {ip: null}),
          ],
        },
      ),
      cid: 'cid-a',
    },
    testNode('b', 'Garage', {clients: [testClient('02:00:00:00:00:03', 'Gamma', {ip: '10.0.0.9'})]}),
  ];
}

describe('MwsClientsTableComponent on a narrow screen', () => {
  let i18n: TestI18n;
  let zones: ReturnType<typeof signal<ClientZones>>;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    i18n = createTestI18n(enCatalog);
    zones = signal<ClientZones>({entries: new Map(), controllerCid: null});

    await TestBed.configureTestingModule({
      imports: [MwsClientsTableComponent],
      providers: [
        {provide: TRANSLATOR, useValue: i18n},
        {provide: ClientZonesStore, useValue: {zones, refresh: vi.fn()}},
      ],
    }).compileComponents();
  });

  function render(value: MwsNode[] = roots()): Fixture {
    const fixture = TestBed.createComponent(MwsClientsTableComponent);

    fixture.componentRef.setInput('roots', value);
    fixture.componentInstance.narrow.set(true);
    fixture.detectChanges();

    return fixture;
  }

  const cards = (fixture: Fixture): HTMLButtonElement[] => {
    return [...fixture.nativeElement.querySelectorAll<HTMLButtonElement>('ul.entries > li > button.entry')];
  };
  const names = (fixture: Fixture): (string | undefined)[] => {
    return cards(fixture).map((card) => card.querySelector('.entry-title')?.textContent?.trim());
  };

  function type(fixture: Fixture, text: string): void {
    const input = fixture.nativeElement.querySelector('mndw-input') as Field;

    input.value = text;

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
  }

  function choose(fixture: Fixture, order: string): void {
    const select = fixture.nativeElement.querySelector('mndw-select') as Field;

    select.value = order;

    select.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
  }

  it('shows each client as one button that opens its drawer, by name to begin with', () => {
    const fixture = render();
    const opened: string[] = [];

    fixture.componentInstance.clientActivated.subscribe((mac) => opened.push(mac));

    expect(fixture.nativeElement.querySelector('mndw-table')).toBeNull();
    expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(cards(fixture)[1]?.getAttribute('aria-label')).toBe('Beta, Cable, Via Kitchen, 10.0.0.2');
    expect(fixture.nativeElement.querySelectorAll('ul.entries [tabindex], ul.entries a, ul.entries input'))
      .toHaveLength(0);

    cards(fixture)[1]?.click();

    expect(opened).toEqual(['02:00:00:00:00:01']);
  });

  it('finds a client by its MAC and then shows the MAC where the address was', () => {
    const fixture = render();

    type(fixture, '00:00:03');

    expect(names(fixture)).toEqual(['Gamma']);
    expect(cards(fixture)[0]?.textContent).toContain('02:00:00:00:00:03');
  });

  it('writes the limit of a client in words on its card, with no second stop for it', () => {
    zones.set({entries: new Map([['02:00:00:00:00:01', ['cid-a']]]), controllerCid: null});

    const fixture = render();
    const beta = cards(fixture)[1];

    expect(beta?.textContent).toContain('Limited to nodes: Kitchen');
    expect(beta?.getAttribute('aria-label')).toContain('Limited to nodes: Kitchen');
    expect(beta?.querySelectorAll('[tabindex], mndw-tooltip')).toHaveLength(0);
  });

  it('orders the cards by the chosen order, and the search and the order are always there', () => {
    const fixture = render();

    choose(fixture, 'node');

    expect(names(fixture)).toEqual(['Gamma', 'Alpha', 'Beta']);
  });

  it('keeps the search and the order when the screen gets wide and narrow again', () => {
    const fixture = render();

    type(fixture, 'a');
    choose(fixture, 'ip');

    const typedIn = fixture.nativeElement.querySelector('mndw-input');

    fixture.componentInstance.narrow.set(false);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mndw-input')).toBe(typedIn);
    expect((fixture.nativeElement.querySelector('mndw-input') as Field).value).toBe('a');
    expect(fixture.nativeElement.querySelector('mndw-table')).not.toBeNull();

    fixture.componentInstance.narrow.set(true);
    fixture.detectChanges();

    expect((fixture.nativeElement.querySelector('mndw-select') as Field).value).toBe('ip');
    expect(names(fixture)).toEqual(['Beta', 'Gamma', 'Alpha']);
  });

  it('does not touch a card whose client did not change when the same data arrives again', () => {
    const fixture = render();
    const before = cards(fixture);
    const watcher = new MutationObserver(() => undefined);

    watcher.observe(fixture.nativeElement, {subtree: true, childList: true, attributes: true, characterData: true});
    fixture.componentRef.setInput('roots', roots());
    fixture.detectChanges();

    const changes = watcher.takeRecords();

    watcher.disconnect();

    expect(cards(fixture).every((card, index) => card === before[index])).toBe(true);
    expect(changes).toHaveLength(0);
  });

  it('keeps the card, its focus and its place when the client moves to another node', () => {
    const fixture = render();
    const alpha = cards(fixture)[0];

    alpha?.focus();

    const moved = roots();
    const [kitchen, garage] = moved;
    const phone = kitchen?.clients.pop();

    if (phone !== undefined) {
      garage?.clients.push(phone);
    }

    fixture.componentRef.setInput('roots', moved);
    fixture.detectChanges();

    expect(cards(fixture)[0]).toBe(alpha);
    expect(document.activeElement).toBe(alpha);
    expect(alpha?.textContent).toContain('Via Garage');
  });

  it('keeps the focus on a card that moves when the order changes', () => {
    const restore = dropFocusOnMove();

    try {
      const fixture = render();

      choose(fixture, 'node');

      const gamma = cards(fixture)[0];

      gamma?.focus();
      choose(fixture, 'name');
      TestBed.inject(ApplicationRef).tick();

      expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma']);
      expect(document.activeElement).toBe(gamma);
    } finally {
      restore();
    }
  });

  it('shows a different text for no clients and for no match', () => {
    expect(render([]).nativeElement.textContent).toContain('No clients connected.');

    const fixture = render();

    type(fixture, 'nothing like this');

    expect(cards(fixture)).toHaveLength(0);
    expect(fixture.nativeElement.textContent).toContain('No clients match your search.');
  });
});
