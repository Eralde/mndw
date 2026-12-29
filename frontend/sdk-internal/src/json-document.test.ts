import {describe, expect, it} from 'vitest';

import {DuplicateJsonKeyError, parseJsonDocument} from './json-document.js';

describe('parseJsonDocument', () => {
  it('rejects repeated members at any object depth and reports their path', () => {
    expect(() => parseJsonDocument('{"backend":{"routes":[{"id":"state","id":"other"}]}}', 'manifest.json'))
      .toThrow('manifest.json: "id" is written twice at backend.routes[0]');
  });

  it('compares decoded member names', () => {
    expect(() => parseJsonDocument('{"back\\u0065nd":{},"backend":{}}', 'manifest.json'))
      .toThrow(DuplicateJsonKeyError);
  });

  it('allows the same member in separate objects', () => {
    expect(parseJsonDocument('{"first":{"kind":"service"},"second":{"kind":"exec"}}', 'manifest.json'))
      .toEqual({first: {kind: 'service'}, second: {kind: 'exec'}});
  });

  it('rejects nesting beyond the shared depth limit', () => {
    const text = `${'['.repeat(257)}0${']'.repeat(257)}`;

    expect(() => parseJsonDocument(text, 'manifest.json')).toThrow('JSON nesting exceeds 256 levels');
  });
});
