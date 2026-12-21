import {describe, expect, it} from 'vitest';
import {TOGGLE_TARGET} from './toggle-target';

describe('TOGGLE_TARGET', () => {
  it('targets each connection root itself', () => {
    expect(TOGGLE_TARGET).toEqual({
      ethernet: 'self',
      ppp: 'self',
      wifi: 'self',
      mobile: 'self',
      dsl: 'self',
      other: 'self',
    });
  });
});
