// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {vueCell} from '@mndw/ui-vue';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ClientRecord} from '../services/clients.js';
import type {ClientNameView} from './cell-views.js';
import ClientNameCell from './ClientNameCell.vue';

function record(overrides: Partial<ClientRecord> = {}): ClientRecord {
  return {
    mac: '02:00:00:00:00:01',
    displayName: 'Alpha',
    hostname: null,
    ip: '192.168.1.2',
    link: 'up',
    active: true,
    connectionType: 'unknown',
    connection: null,
    uptime: null,
    lastSeen: null,
    traffic: null,
    remembered: null,
    ...overrides,
  };
}

const parkedNodes: HTMLElement[] = [];

afterEach(() => {
  for (const node of parkedNodes.splice(0)) {
    node.remove();
  }
});

describe('ClientNameCell through vueCell', () => {
  it('keeps the status indicator round without shrinking', () => {
    const node = document.createElement('div');

    document.body.appendChild(node);
    parkedNodes.push(node);

    const renderer = vueCell<ClientRecord, ClientNameView>()(ClientNameCell)();

    renderer.mount({
      node,
      row: record({displayName: 'A very long client name that would otherwise squeeze the status dot'}),
      value: {
        displayName: 'A very long client name that would otherwise squeeze the status dot',
        link: {tone: 'up', label: 'Online'},
      },
      colId: 'name',
    });

    const indicator = node.querySelector<HTMLElement>('.clients-table__status-indicator');
    const style = indicator === null ? null : getComputedStyle(indicator);

    expect(style?.flexShrink).toBe('0');
    expect(style?.width).toBe(style?.height);

    renderer.destroy();
  });

  it('renders, updates on fresh VNodes, and destroys without leaking cell props', () => {
    const node = document.createElement('div');

    document.body.appendChild(node);
    parkedNodes.push(node);

    const renderer = vueCell<ClientRecord, ClientNameView>()(ClientNameCell)();

    renderer.mount({
      node,
      row: record(),
      value: {displayName: 'Alpha', link: {tone: 'up', label: 'Online'}},
      colId: 'name',
    });

    const initialCell = node.querySelector('.client-name-cell');

    expect(initialCell?.firstElementChild?.classList.contains('clients-table__status-indicator')).toBe(true);
    expect(node.querySelector('span.client-name')?.textContent).toBe('Alpha');

    renderer.update({
      node,
      row: record({displayName: 'Beta', link: 'down'}),
      value: {displayName: 'Beta', link: {tone: 'down', label: 'Offline'}},
      colId: 'name',
    });

    const span = node.querySelector('span.client-name');

    expect(span?.textContent).toBe('Beta');
    expect(node.querySelector('.clients-table__dot--down')).not.toBeNull();
    expect(span?.getAttribute('row')).toBeNull();
    expect(span?.getAttribute('value')).toBeNull();
    expect(span?.getAttribute('col-id')).toBeNull();

    renderer.destroy();
    expect(node.textContent).toBe('');
  });

  describe('wake action', () => {
    function mountCell(wake: ClientNameView['wake']): HTMLElement {
      const node = document.createElement('div');

      document.body.appendChild(node);
      parkedNodes.push(node);

      vueCell<ClientRecord, ClientNameView>()(ClientNameCell)().mount({
        node,
        row: record({active: false, link: null}),
        value: {displayName: 'Alpha', link: {tone: 'unavailable', label: 'Unavailable'}, wake},
        colId: 'name',
      });

      return node;
    }

    it('draws no button on a row without the action', () => {
      expect(mountCell(undefined).querySelector('mndw-button')).toBeNull();
    });

    it('labels the button for the client and runs the action on click', () => {
      const onWake = vi.fn();
      const button = mountCell({label: 'Wake', ariaLabel: 'Wake Alpha', isSending: () => false, onWake})
        .querySelector<HTMLElement>('mndw-button');

      expect(button?.textContent?.trim()).toBe('Wake');
      expect(button?.getAttribute('aria-label')).toBe('Wake Alpha');
      // A defined button takes these as properties, an undefined one as attributes.
      expect(button?.getAttribute('variant') ?? (button as unknown as {variant: string}).variant).toBe('secondary');
      expect(button?.getAttribute('size') ?? (button as unknown as {size: string}).size).toBe('sm');
      expect(button?.hasAttribute('data-no-activate')).toBe(true);

      button?.click();

      expect(onWake).toHaveBeenCalledTimes(1);
    });

    it('keeps the button focusable but ignores clicks while sending', () => {
      const onWake = vi.fn();
      const button = mountCell({label: 'Wake', ariaLabel: 'Wake Alpha', isSending: () => true, onWake})
        .querySelector<HTMLElement>('mndw-button');

      button?.click();

      expect(button?.hasAttribute('disabled')).toBe(false);
      expect(button?.getAttribute('aria-busy')).toBe('true');
      expect(button?.getAttribute('aria-disabled')).toBe('true');
      expect(onWake).not.toHaveBeenCalled();
    });

    it('keeps the label while sending, so the button does not change size', () => {
      const button = mountCell({label: 'Wake', ariaLabel: 'Wake Alpha', isSending: () => true, onWake: vi.fn()})
        .querySelector<HTMLElement>('mndw-button');

      expect(button?.textContent?.trim()).toBe('Wake');
    });

    it('puts the button under the name and keeps the full name in the title', () => {
      const node = mountCell({label: 'Wake', ariaLabel: 'Wake Alpha', isSending: () => false, onWake: vi.fn()});
      const body = node.querySelector('.client-name-cell__body');

      expect(body?.children[0]?.classList.contains('client-name')).toBe(true);
      expect(body?.children[0]?.getAttribute('title')).toBe('Alpha');
      expect(body?.children[1]?.tagName.toLowerCase()).toBe('mndw-button');
    });

    // happy-dom has no layout, so the rules that keep a long name inside its cell are read from the stylesheet.
    it('ends a long name with an ellipsis at the edge of its own cell', () => {
      const source = readFileSync(join(import.meta.dirname, 'ClientNameCell.vue'), 'utf8');
      const rule = (selector: string): string =>
        new RegExp(`(?:^|\\n)${selector.replace(/\./g, '\\.')}\\s*\\{([^}]*)\\}`).exec(source)?.[1] ?? '';

      expect(rule('.client-name')).toMatch(/overflow:\s*hidden/);
      expect(rule('.client-name')).toMatch(/text-overflow:\s*ellipsis/);
      expect(rule('.client-name')).toMatch(/white-space:\s*nowrap/);
      expect(rule('.client-name')).toMatch(/align-self:\s*stretch/);
      expect(rule('.client-name')).not.toMatch(/(?<!min-)width/);
      expect(rule('.client-name-cell__body')).toMatch(/min-width:\s*0/);
    });
  });

  describe('open action', () => {
    function mountOpenCell(onOpen: () => void): HTMLElement {
      const node = document.createElement('div');

      document.body.appendChild(node);
      parkedNodes.push(node);

      vueCell<ClientRecord, ClientNameView>()(ClientNameCell)().mount({
        node,
        row: record(),
        value: {
          displayName: 'Alpha',
          link: {tone: 'up', label: 'Online'},
          open: {ariaLabel: 'Client settings: Alpha', onOpen},
        },
        colId: 'name',
      });

      return node;
    }

    it('renders the name as a button that opens on click and keeps the title', () => {
      const onOpen = vi.fn();
      const node = mountOpenCell(onOpen);
      const button = node.querySelector<HTMLButtonElement>('button.client-name--button');

      expect(button?.type).toBe('button');
      expect(button?.textContent).toBe('Alpha');
      expect(button?.getAttribute('title')).toBe('Alpha');
      expect(button?.getAttribute('aria-label')).toBe('Client settings: Alpha');
      expect(button?.getAttribute('data-client-settings')).toBe('02:00:00:00:00:01');

      button?.click();

      expect(onOpen).toHaveBeenCalledOnce();
    });

    it('looks like the plain name text and shows a focus ring', () => {
      const source = readFileSync(join(import.meta.dirname, 'ClientNameCell.vue'), 'utf8');
      const rule = (selector: string): string =>
        new RegExp(`(?:^|\\n)${selector.replace(/[.()]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(source)?.[1] ?? '';

      expect(rule('.client-name--button')).toMatch(/padding:\s*0/);
      expect(rule('.client-name--button')).toMatch(/border:\s*0/);
      expect(rule('.client-name--button')).toMatch(/background:\s*none/);
      expect(rule('.client-name--button')).toMatch(/font:\s*inherit/);
      expect(rule('.client-name--button:focus-visible')).toMatch(/outline:\s*var\(--mndw-focus-w\)/);
    });
  });
});
