import {describe, expect, it} from 'vitest';
import './index.js';

describe('@mndw/ui-angular', () => {
  it('keeps Angular forms out of its main entrypoint', async () => {
    const entrypoint = await import('./index.js');

    expect(Object.keys(entrypoint)).not.toContain('MndwCheckedValueAccessor');
    expect(Object.keys(entrypoint)).not.toContain('MndwGroupValueAccessor');
    expect(Object.keys(entrypoint)).not.toContain('MndwSelectValueAccessor');
    expect(Object.keys(entrypoint)).toContain('MndwReorderDirective');
  });
});
