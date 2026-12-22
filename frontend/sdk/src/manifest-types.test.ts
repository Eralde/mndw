import {describe, expectTypeOf, it} from 'vitest';
import type {PageManifest, WidgetSize} from '../../sdk-internal/src/manifest.js';

describe('manifest types', () => {
  it('gives page widgets the shared widget size type', () => {
    expectTypeOf<NonNullable<PageManifest['widget']>['size']>().toEqualTypeOf<WidgetSize>();
  });

  it('makes the page frame option optional', () => {
    expectTypeOf<PageManifest['frame']>().toEqualTypeOf<boolean | undefined>();
  });
});
