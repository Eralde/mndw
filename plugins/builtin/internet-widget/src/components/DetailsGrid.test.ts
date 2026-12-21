import {mount, unmount} from 'svelte';
import {afterEach, describe, expect, it} from 'vitest';
import {createTestI18n} from '@mndw/sdk/testing';
import messages from '../../i18n/en.json';
import DetailsGrid from './DetailsGrid.svelte';

const apps: Array<ReturnType<typeof mount>> = [];
const targets: HTMLElement[] = [];

function render(columns?: 'one' | 'two'): HTMLElement {
  const target = document.createElement('div');
  const translator = createTestI18n(messages);

  document.body.append(target);

  const app = mount(DetailsGrid, {
    target,
    props: {
      name: 'dev',
      translator,
      rows: [{id: 'network', value: 'dev'}],
      ...(columns === undefined ? {} : {columns}),
    },
  });

  apps.push(app);
  targets.push(target);

  return target;
}

afterEach(() => {
  while (apps.length > 0) {
    const app = apps.pop();

    if (app !== undefined) {
      void unmount(app);
    }
  }

  while (targets.length > 0) {
    targets.pop()?.remove();
  }
});

describe('DetailsGrid columns', () => {
  it('renders one column by default', () => {
    expect(render().querySelector('.details-grid')?.classList.contains('details-grid--two-columns')).toBe(false);
  });

  it('renders two columns when selected', () => {
    expect(render('two').querySelector('.details-grid')?.classList.contains('details-grid--two-columns')).toBe(true);
  });
});
