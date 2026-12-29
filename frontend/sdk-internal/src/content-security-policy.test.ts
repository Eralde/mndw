import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {
  CONTENT_SECURITY_POLICY_ENFORCE,
  CONTENT_SECURITY_POLICY_ENFORCE_WITHOUT_FRAME_ANCESTORS,
  CONTENT_SECURITY_POLICY_REPORT_ONLY,
  contentSecurityPolicyHeaders,
  inlineScriptHashes,
} from './content-security-policy.js';

interface InlineScriptFixture {
  readonly cases: readonly {
    readonly name: string;
    readonly html: string;
    readonly hashes: readonly string[];
  }[];
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../contracts/csp/inline-scripts.json', import.meta.url), 'utf8'),
) as InlineScriptFixture;

describe('inline script hashes', () => {
  it.each(fixture.cases)('$name', ({html, hashes}) => {
    expect(inlineScriptHashes(html)).toEqual(hashes);
  });
});

describe('content security policy headers', () => {
  it('keeps script-src last and allows WebAssembly for login', () => {
    const headers = contentSecurityPolicyHeaders({html: '<script>boot()</script>', scriptSources: []});

    expect(headers.enforced).toBe(
      `${CONTENT_SECURITY_POLICY_ENFORCE} 'sha256-MeZS89WlF0u+o0hCvHTBt4q1WHU+U+sJKgbdRUc36mY='`,
    );
    expect(headers.enforced).toContain('script-src \'self\' \'wasm-unsafe-eval\'');
    expect(headers.reportOnly).toBe(CONTENT_SECURITY_POLICY_REPORT_ONLY);
    expect(CONTENT_SECURITY_POLICY_ENFORCE_WITHOUT_FRAME_ANCESTORS).toBe(
      'object-src \'none\'; base-uri \'none\'; form-action \'self\'; worker-src \'self\' blob:; script-src \'self\' \'wasm-unsafe-eval\'',
    );
  });

  it('adds requested script sources before inline hashes', () => {
    const headers = contentSecurityPolicyHeaders({
      html: '<script>boot()</script>',
      scriptSources: ['http://localhost:5173', 'http://127.0.0.1:5173'],
    });

    expect(headers.enforced).toContain(
      'script-src \'self\' \'wasm-unsafe-eval\' http://localhost:5173 http://127.0.0.1:5173',
    );
    expect(headers.enforced.endsWith('\'sha256-MeZS89WlF0u+o0hCvHTBt4q1WHU+U+sJKgbdRUc36mY=\'')).toBe(true);
  });
});
