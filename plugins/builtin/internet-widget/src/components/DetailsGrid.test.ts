import {mount, unmount} from 'svelte';
import {describe, expect, it} from 'vitest';
import {createTestI18n} from '@mndw/sdk/testing';
import messages from '../../i18n/en.json';
import DetailsGrid from './DetailsGrid.svelte';

describe('DetailsGrid label typography', () => {
  it('uses the body type token and label class', async () => {
    const target = document.createElement('div');

    document.body.append(target);

    const app = mount(
      DetailsGrid,
      {
        target,
        props: {
          name: 'dev',
          translator: createTestI18n(messages),
          rows: [{id: 'network', value: 'dev'}],
          columns: 1,
        },
      },
    );

    try {
      const label = target.querySelector('dt');

      expect(label?.classList.contains('details-grid__label')).toBe(true);
      expect(label?.classList.contains('mndw-type-body')).toBe(true);
      expect(label?.classList.contains('mndw-type-caption')).toBe(false);
    } finally {
      await unmount(app);
      target.remove();
    }
  });
});
