import {describe, expect, it} from 'vitest';
import {vMndwReorder} from './index.js';

describe('@mndw/ui-vue', () => {
  it('resolves its public entrypoint', () => {
    expect(vMndwReorder).toMatchObject({
      mounted: expect.any(Function),
      updated: expect.any(Function),
      unmounted: expect.any(Function),
    });
  });
});
