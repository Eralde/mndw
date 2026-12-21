import {describe, expect, it} from 'vitest';
import {createCollection} from '../fixtures/model-fixture';
import {showValue} from './show';

describe('showValue', () => {
  it('reads raw live fields and returns undefined for missing keys', () => {
    const mobile = createCollection().get('MwsMobile10');

    expect(mobile ? showValue(mobile, 'sim') : null).toBe('NOT_INSERTED');
    expect(mobile ? showValue(mobile, 'missing-field') : null).toBeUndefined();
  });
});
