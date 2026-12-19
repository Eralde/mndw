import {expect, it} from 'vitest';
import {MAX_DESCRIPTION_LENGTH, validatePortDescription} from './description.js';

it('trims valid names and enforces the router description limit', () => {
  expect(validatePortDescription(' Office uplink ')).toEqual({kind: 'valid', value: 'Office uplink'});
  expect(validatePortDescription(' '.repeat(2))).toEqual({kind: 'invalid', reason: 'empty'});
  expect(validatePortDescription('x'.repeat(MAX_DESCRIPTION_LENGTH + 1))).toEqual({kind: 'invalid',
    reason: 'too-long'});
});
