import {ApplicationRef, signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode, MwsOfflineClient} from '../../domain/mws/mws.types';
import {type ClientZones, ClientZonesStore} from '../../services/client-zones.store';
import {ClientsViewStore} from '../../services/clients-view.store';
import {fakeClientsView} from '../../test-support/clients-view.fake';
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

function away(mac: string, name: string, remembered: MwsOfflineClient['remembered'] = null): MwsOfflineClient {
  return {...testClient(mac, name, {connection: 'unknown', active: false}), remembered};
}

describe('MwsClientsTableComponent on a narrow screen', () => {
  let i18n: TestI18n;
  let zones: ReturnType<typeof signal<ClientZones>>;
  let view: ReturnType<typeof fakeClientsView>;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    i18n = createTestI18n(enCatalog);
    zones = signal<ClientZones>({entries: new Map(), controllerCid: null});
    view = fakeClientsView();

    await TestBed.configureTestingModule({
      imports: [MwsClientsTableComponent],
      providers: [
        {provide: TRANSLATOR, useValue: i18n},
        {provide: ClientZonesStore, useValue: {zones, refresh: vi.fn()}},
        {provide: ClientsViewStore, useValue: view},
      ],
    }).compileComponents();
  });

  function render(value: MwsNode[] = roots(), offline: MwsOfflineClient[] = []): Fixture {
    const fixture = TestBed.createComponent(MwsClientsTableComponent);

    fixture.componentRef.setInput('roots', value);
    fixture.componentRef.setInput('offline', offline);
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

  describe('with clients that are not online', () => {
    const offline = (): MwsOfflineClient[] => [
      away('02:00:00:00:00:12', 'Zulu'),
      away('02:00:00:00:00:11', 'Echo', {kind: 'wifi', node: {kind: 'controller'}, ageSeconds: 7300}),
    ];
    // The node a client was last connected to is named from the map: here the controller is "Kitchen".
    const home = (): MwsNode[] => roots().map((root, index) => ({...root, isController: index === 0}));
    const lists = (fixture: Fixture): HTMLElement[] => [...fixture.nativeElement.querySelectorAll('ul.entries')];
    const count = (fixture: Fixture): string | undefined => {
      return fixture.nativeElement.querySelector('.entries-count')?.textContent?.trim();
    };

    it('shows them in a group of their own under the others, with a heading and what the device remembers', () => {
      const fixture = render(home(), offline());
      const [online, offlineGroup] = lists(fixture);

      expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma', 'Echo', 'Zulu']);
      expect(online?.getAttribute('aria-label')).toBe('Clients');
      expect(fixture.nativeElement.querySelectorAll('.entries-heading')).toHaveLength(1);
      expect(offlineGroup?.getAttribute('aria-labelledby')).toBe(
        fixture.nativeElement.querySelector('.entries-heading').id,
      );
      expect(fixture.nativeElement.querySelector('h2.entries-heading').textContent.trim()).toBe('Offline');
      expect(cards(fixture)[3]?.getAttribute('aria-label')).toBe(
        'Echo, Offline, Last time: Wi-Fi, node “Kitchen”, 2 hours ago',
      );
      expect(cards(fixture)[4]?.getAttribute('aria-label')).toBe('Zulu, Offline');
      expect(cards(fixture)[3]?.querySelector('.status-dot.active')).toBeNull();
      expect(cards(fixture)[0]?.querySelector('.status-dot.active')).not.toBeNull();
    });

    it('count both groups, and only the online ones when nobody is offline', () => {
      expect(count(render(roots(), offline()))).toBe('Online: 3 · Offline: 2');
      expect(count(render())).toBe('Online: 3');
    });

    it('announce the count only while the person searches, not at every read of the device', () => {
      const fixture = render(roots(), offline());
      const line = (): Element | null => fixture.nativeElement.querySelector('.entries-count');

      expect(line()?.getAttribute('role')).toBeNull();

      type(fixture, 'zul');

      expect(line()?.getAttribute('role')).toBe('status');

      type(fixture, '');

      expect(line()?.getAttribute('role')).toBeNull();
    });

    it('are searched with the others: the count says how many of all, a group without a match goes with its heading', () => {
      const fixture = render(roots(), offline());

      type(fixture, 'zul');

      expect(names(fixture)).toEqual(['Zulu']);
      expect(count(fixture)).toBe('Showing 1 of 5');
      expect(lists(fixture)).toHaveLength(1);

      type(fixture, 'gamma');

      expect(names(fixture)).toEqual(['Gamma']);
      expect(fixture.nativeElement.querySelectorAll('.entries-heading')).toHaveLength(0);
    });

    it('follow the chosen order like the others, and go by name where they have no value for it', () => {
      const fixture = render(roots(), offline());

      choose(fixture, 'ip');

      expect(names(fixture)).toEqual(['Beta', 'Gamma', 'Alpha', 'Echo', 'Zulu']);
    });

    const toggle = (fixture: Fixture): HTMLElement & {checked: boolean} => {
      return fixture.nativeElement.querySelector('mndw-switch.show-offline');
    };

    it('leave the list while the switch is off, and the count still says that they are there', () => {
      view.showOffline.set(false);

      const fixture = render(roots(), offline());

      expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma']);
      expect(fixture.nativeElement.querySelectorAll('.entries-heading')).toHaveLength(0);
      expect(count(fixture)).toBe('Online: 3 · Offline: 2');
    });

    it('are left out of the search while the switch is off: it counts what is shown', () => {
      view.showOffline.set(false);

      const fixture = render(roots(), offline());

      type(fixture, 'alp');

      expect(count(fixture)).toBe('Showing 1 of 3');

      type(fixture, 'zul');

      expect(names(fixture)).toEqual([]);
      expect(fixture.nativeElement.querySelector('.status')?.textContent).toContain('No clients match');
    });

    it('are not drawn before the saved choice is read, and the switch shows no state before then', () => {
      view.ready.set(false);

      const fixture = render(roots(), offline());

      expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma']);
      expect(toggle(fixture).classList.contains('pending')).toBe(true);

      view.ready.set(true);
      fixture.detectChanges();

      expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma', 'Echo', 'Zulu']);
      expect(toggle(fixture).classList.contains('pending')).toBe(false);
    });

    it('have their switch even when nobody is offline, and the switch hands its move to the store', () => {
      const fixture = render();
      const control = toggle(fixture);

      expect(control.getAttribute('aria-label')).toBe('Show offline');

      control.checked = false;

      control.dispatchEvent(new Event('change'));

      expect(view.setShowOffline).toHaveBeenCalledWith(false);
    });

    it('keep the focus on the switch while it takes them away and brings them back', () => {
      const fixture = render(roots(), offline());
      const control = toggle(fixture);

      control.tabIndex = 0;

      control.focus();
      view.showOffline.set(false);
      fixture.detectChanges();
      TestBed.inject(ApplicationRef).tick();

      expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma']);
      expect(document.activeElement).toBe(control);

      view.showOffline.set(true);
      fixture.detectChanges();
      TestBed.inject(ApplicationRef).tick();

      expect(names(fixture)).toHaveLength(5);
      expect(document.activeElement).toBe(control);
    });

    it('move to the other group with the focus when a client goes offline, and back when it returns', () => {
      const restore = dropFocusOnMove();

      try {
        const fixture = render();

        // The last one by name: going offline it keeps its place in the order, and changes only the group.
        cards(fixture)[2]?.focus();

        const fewer = roots();

        fewer[1]?.clients.shift();
        fixture.componentRef.setInput('roots', fewer);
        fixture.componentRef.setInput('offline', [away('02:00:00:00:00:03', 'Gamma')]);
        fixture.detectChanges();
        TestBed.inject(ApplicationRef).tick();

        expect(names(fixture)).toEqual(['Alpha', 'Beta', 'Gamma']);
        expect(lists(fixture)).toHaveLength(2);
        expect(document.activeElement).toBe(cards(fixture)[2]);
        expect(document.activeElement?.getAttribute('aria-label')).toBe('Gamma, Offline');

        fixture.componentRef.setInput('roots', roots());
        fixture.componentRef.setInput('offline', []);
        fixture.detectChanges();
        TestBed.inject(ApplicationRef).tick();

        expect(lists(fixture)).toHaveLength(1);
        expect(document.activeElement?.getAttribute('aria-label')).toContain('Gamma, Wi-Fi');
      } finally {
        restore();
      }
    });
  });
});
