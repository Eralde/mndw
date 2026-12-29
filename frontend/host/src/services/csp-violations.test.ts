import {describe, expect, it} from 'vitest';

import {type CspViolationEventLike, CspViolationLog} from './csp-violations.js';

const ORIGIN = 'https://192.168.1.1';
const FIRST_SEEN = new Date('2026-12-26T10:00:00.000Z');

function createLog(): CspViolationLog {
  return new CspViolationLog(() => ORIGIN, () => FIRST_SEEN);
}

function violation(overrides: Partial<CspViolationEventLike> = {}): CspViolationEventLike {
  return {
    blockedURI: 'eval',
    effectiveDirective: 'script-src-elem',
    disposition: 'enforce',
    sourceFile: `${ORIGIN}/assets/index-1.js`,
    lineNumber: 7,
    ...overrides,
  };
}

describe('CSP violation log', () => {
  it('counts repeats of one violation and stores it once', () => {
    const log = createLog();

    log.record(violation());
    log.record(violation());

    // A difference in any one field makes another record.
    log.record(violation({lineNumber: 8}));
    log.record(violation({effectiveDirective: 'script-src'}));
    log.record(violation({blockedURI: 'inline'}));
    log.record(violation({sourceFile: `${ORIGIN}/assets/index-2.js`}));

    expect(log.snapshot()).toEqual({
      violations: [
        {
          disposition: 'enforce',
          directive: 'script-src-elem',
          blocked: 'eval',
          source: '/assets/index-1.js',
          line: 7,
          count: 2,
          firstSeen: '2026-12-26T10:00:00.000Z',
        },
        expect.objectContaining({line: 8, count: 1}),
        expect.objectContaining({directive: 'script-src', count: 1}),
        expect.objectContaining({blocked: 'inline', count: 1}),
        expect.objectContaining({source: '/assets/index-2.js', count: 1}),
      ],
      dropped: 0,
    });
  });

  it('keeps 50 different violations, counts the rest as dropped and still counts repeats of kept ones', () => {
    const log = createLog();

    for (let line = 1; line <= 53; line += 1) {
      log.record(violation({lineNumber: line}));
    }

    log.record(violation({lineNumber: 1}));

    const snapshot = log.snapshot();

    expect(snapshot.violations).toHaveLength(50);
    expect(snapshot.dropped).toBe(3);
    expect(snapshot.violations[0]?.count).toBe(2);
  });

  it('keeps only the origin of another site and the path of our own address, without query', () => {
    const log = createLog();

    log.record(violation({
      blockedURI: 'https://api.telegram.org/bot123:SECRET/sendMessage?chat=1',
      sourceFile: `${ORIGIN}/assets/app.js?v=abc#frag`,
    }));
    log.record(violation({blockedURI: `${ORIGIN}/other/file.js?token=1`}));
    log.record(violation({blockedURI: 'data:text/javascript,alert(1)', sourceFile: 'https://cdn.example.org/a/b.js'}));
    log.record(violation({blockedURI: 'wss://relay.example.org:8443/socket/SECRET?x=1'}));

    expect(log.snapshot().violations.map(({blocked, source}) => ({blocked, source}))).toEqual([
      {blocked: 'https://api.telegram.org', source: '/assets/app.js'},
      {blocked: '/other/file.js', source: '/assets/index-1.js'},
      {blocked: 'data:', source: 'https://cdn.example.org'},
      {blocked: 'wss://relay.example.org:8443', source: '/assets/index-1.js'},
    ]);
  });

  it('cuts every text at 200 characters', () => {
    const log = createLog();

    log.record(violation({effectiveDirective: 'x'.repeat(500), blockedURI: 'y'.repeat(500)}));

    const [stored] = log.snapshot().violations;

    expect(stored?.directive).toHaveLength(200);
    expect(stored?.blocked).toHaveLength(200);
  });

  it('names the plugin from the script or the blocked address', () => {
    const log = createLog();

    log.record(violation({sourceFile: `${ORIGIN}/plugins/mws-page/index.js`}));
    log.record(violation({sourceFile: `${ORIGIN}/user-plugins/my%20plugin/index.js`}));
    log.record(violation({blockedURI: `${ORIGIN}/plugins/chart/lib.js`}));
    log.record(violation({sourceFile: 'https://evil.example.org/plugins/fake/index.js'}));

    expect(log.snapshot().violations.map(({plugin}) => plugin)).toEqual([
      'mws-page',
      'my plugin',
      'chart',
      undefined,
    ]);
  });

  it('ignores reports raised by browser extensions', () => {
    const log = createLog();

    log.record(violation({blockedURI: 'inline', sourceFile: 'chrome-extension://abc/content.js'}));
    log.record(violation({blockedURI: 'moz-extension://abc/x.js'}));
    log.record(violation({blockedURI: 'safari-web-extension://abc/x.js'}));
    log.record(violation({blockedURI: 'inline', sourceFile: 'chrome-extension'}));
    log.record(violation({blockedURI: 'moz-extension'}));
    log.record(violation({blockedURI: 'safari-web-extension'}));

    expect(log.snapshot()).toEqual({violations: [], dropped: 0});
  });

  it('takes the directive from violatedDirective when the effective one is empty', () => {
    const log = createLog();

    log.record(violation({effectiveDirective: '', violatedDirective: 'script-src'}));

    expect(log.snapshot().violations[0]?.directive).toBe('script-src');
  });

  it('keeps report-only reports apart from blocked ones', () => {
    const log = createLog();

    log.record(violation({disposition: 'report'}));
    log.record(violation());

    expect(log.snapshot().violations.map(({disposition}) => disposition)).toEqual(['report', 'enforce']);
  });
});
