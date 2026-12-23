// @vitest-environment happy-dom
import {afterEach, expect, it} from 'vitest';
import {vueCell} from '@mndw/ui-vue';
import type {ClientRecord} from '../services/clients.js';
import type {AddressView} from './cell-views.js';
import AddressCell from './AddressCell.vue';

const parked: HTMLElement[] = [];

afterEach(() => {
  for (const node of parked.splice(0)) {
    node.remove();
  }
});

it('renders the address with the MAC as its own secondary line', () => {
  const node = document.createElement('div');
  const row = {mac: '02:00:00:00:00:01'} as ClientRecord;

  document.body.appendChild(node);
  parked.push(node);

  const renderer = vueCell<ClientRecord, AddressView>()(AddressCell)();

  renderer.mount({node, row, value: {primary: '10.0.0.1', mac: row.mac}, colId: 'address'});

  expect(node.querySelector('.address-cell > span:first-child')?.textContent).toBe('10.0.0.1');
  expect(node.querySelector('.address-cell__mac')?.textContent).toBe('02:00:00:00:00:01');

  renderer.destroy();
});
