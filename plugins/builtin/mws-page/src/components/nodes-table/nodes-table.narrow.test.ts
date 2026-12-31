import {ApplicationRef} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import type {NodeAlert} from '../../domain/mws/node-alerts';
import {NodeTableColumnsStore} from '../../services/node-table-columns.store';
import {CABLE_100, attach, dropFocusOnMove, testClient, testNode} from '../../test-support/entry-card-test-support';
import {FakePluginStorage} from '../../test-support/plugin-storage.fake';
import {PLUGIN_STORAGE, TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import {MwsNodesTableComponent} from './nodes-table.component';
import {FEW_NODES} from './node-cards';

type Fixture = ReturnType<typeof TestBed.createComponent<MwsNodesTableComponent>>;
type Field = HTMLElement & {value: string};

/** The controller and `count - 1` extenders named "Node 1", "Node 2" and so on. */
function mesh(count: number): MwsNode[] {
  const controller = testNode('n0', 'Home', {isController: true, ip: '192.168.1.1'});
  const extenders = Array.from(
    {length: count - 1},
    (_, index) => {
      return testNode(`n${index + 1}`, `Node ${index + 1}`, {backhaul: CABLE_100});
    },
  );

  return [attach(controller, ...extenders)];
}

describe('MwsNodesTableComponent on a narrow screen', () => {
  let i18n: TestI18n;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    i18n = createTestI18n(enCatalog);

    await TestBed.configureTestingModule({
      imports: [MwsNodesTableComponent],
      providers: [
        NodeTableColumnsStore,
        {provide: PLUGIN_STORAGE, useValue: new FakePluginStorage()},
        {provide: TRANSLATOR, useValue: i18n},
      ],
    }).compileComponents();
  });

  function render(roots: MwsNode[], alerts = new Map<string, readonly NodeAlert[]>()): Fixture {
    const fixture = TestBed.createComponent(MwsNodesTableComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('alerts', alerts);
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
  const field = (fixture: Fixture): Field | null => fixture.nativeElement.querySelector('mndw-input');
  const orderSelect = (fixture: Fixture): Field | null => fixture.nativeElement.querySelector('mndw-select');

  function type(fixture: Fixture, text: string): void {
    const input = field(fixture);

    if (input === null) {
      throw new Error('no search field');
    }

    input.value = text;

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
  }

  function choose(fixture: Fixture, order: string): void {
    const select = orderSelect(fixture);

    if (select === null) {
      throw new Error('no order list');
    }

    select.value = order;

    select.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
  }

  it('shows each node as one button that opens it, with its words in the name and no second stop inside', () => {
    const roots = mesh(3);
    const [controller] = roots;
    const kitchen = controller?.children[0]?.node;

    if (kitchen === undefined) {
      throw new Error('no node');
    }

    kitchen.clients.push(testClient('m', 'Phone'));

    const fixture = render(roots, new Map([[kitchen.id, [{kind: 'no-wpa3', message: null}]]]));
    const opened: string[] = [];

    fixture.componentInstance.nodeActivated.subscribe((id) => opened.push(id));

    const buttons = cards(fixture);

    expect(fixture.nativeElement.querySelector('mndw-table')).toBeNull();
    expect(buttons).toHaveLength(3);
    expect(buttons[1]?.getAttribute('aria-label')).toBe(
      'Node 1, Online, 1 client, Via Home, Cable 100 Mb/s, No WPA3 support',
    );
    expect(buttons[1]?.textContent).toContain('No WPA3 support');
    expect(fixture.nativeElement.querySelectorAll('ul.entries li > :not(button)')).toHaveLength(0);
    expect(fixture.nativeElement.querySelectorAll('ul.entries [tabindex], ul.entries a, ul.entries input'))
      .toHaveLength(0);

    buttons[1]?.click();

    expect(opened).toEqual(['n1']);
  });

  it('does not touch a card whose node did not change when the same data arrives again', () => {
    const fixture = render(mesh(4));
    const before = cards(fixture);
    const watcher = new MutationObserver(() => undefined);

    watcher.observe(fixture.nativeElement, {subtree: true, childList: true, attributes: true, characterData: true});
    fixture.componentRef.setInput('roots', mesh(4));
    fixture.detectChanges();

    const changes = watcher.takeRecords();

    watcher.disconnect();

    expect(cards(fixture).every((card, index) => card === before[index])).toBe(true);
    expect(changes).toHaveLength(0);
  });

  it('changes only the card whose node changed', () => {
    const fixture = render(mesh(4));
    const before = cards(fixture);
    const roots = mesh(4);
    const changed = roots[0]?.children[1]?.node;

    if (changed !== undefined) {
      changed.clients.push(testClient('m', 'Phone'));
    }

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    expect(cards(fixture).every((card, index) => card === before[index])).toBe(true);
    expect(cards(fixture)[2]?.textContent).toContain('1 client');
    expect(cards(fixture)[1]?.textContent).toContain('0 clients');
  });

  it('keeps the focus on a card that moves when the order changes', () => {
    const restore = dropFocusOnMove();

    try {
      const roots = mesh(7);
      const [controller] = roots;

      controller?.children[5]?.node.clients.push(testClient('m', 'Phone'), testClient('n', 'Tablet'));

      const fixture = render(roots);

      choose(fixture, 'clients');
      expect(names(fixture)[0]).toBe('Node 6');

      const focused = cards(fixture)[0];

      focused?.focus();
      choose(fixture, 'tree');
      TestBed.inject(ApplicationRef).tick();

      expect(names(fixture)[0]).toBe('Home');
      expect(document.activeElement).toBe(focused);
      expect(focused?.isConnected).toBe(true);
    } finally {
      restore();
    }
  });

  it('keeps the search and the order when the screen gets wide and narrow again', () => {
    const fixture = render(mesh(7));

    type(fixture, 'node');
    choose(fixture, 'name');

    const typedIn = field(fixture);

    fixture.componentInstance.narrow.set(false);
    fixture.detectChanges();

    // The same field: a new one would drop the cursor of a person who turns the phone while typing.
    expect(field(fixture)).toBe(typedIn);
    expect(field(fixture)?.value).toBe('node');
    expect(fixture.nativeElement.querySelector('mndw-table')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('mndw-select')).toBeNull();

    fixture.componentInstance.narrow.set(true);
    fixture.detectChanges();

    expect(field(fixture)?.value).toBe('node');
    expect(orderSelect(fixture)?.value).toBe('name');
    expect(names(fixture)).toHaveLength(6);
    expect(names(fixture)[0]).toBe('Node 1');
  });

  it(`hides the search and the order while there are ${FEW_NODES} nodes or fewer, and shows them for more`, () => {
    expect(field(render(mesh(FEW_NODES)))).toBeNull();
    expect(orderSelect(render(mesh(FEW_NODES)))).toBeNull();
    expect(field(render(mesh(FEW_NODES + 1)))).not.toBeNull();
    expect(orderSelect(render(mesh(FEW_NODES + 1)))).not.toBeNull();
  });

  it.each(['focusin', 'pointerdown'])(
    'keeps the bar once a person has touched it (%s), also when the list gets short',
    (
      touch,
    ) => {
      const fixture = render(mesh(FEW_NODES + 1));

      field(fixture)?.dispatchEvent(new Event(touch, {bubbles: true}));
      fixture.componentRef.setInput('roots', mesh(2));
      fixture.detectChanges();

      expect(field(fixture)).not.toBeNull();
      expect(orderSelect(fixture)).not.toBeNull();
    },
  );

  it('shows a different text for no nodes and for no match', () => {
    const empty = render([]);

    expect(empty.nativeElement.textContent).toContain('No nodes connected.');

    const fixture = render(mesh(8));

    type(fixture, 'nothing like this');

    expect(cards(fixture)).toHaveLength(0);
    expect(fixture.nativeElement.textContent).toContain('No nodes match your filter.');
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });
});
