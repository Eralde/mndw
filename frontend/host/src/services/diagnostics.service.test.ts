// @vitest-environment happy-dom
import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
  type DiagnosticsDependencies,
  type RequestFn,
  downloadDiagnostics,
  formatDiagnosticsReport,
} from './diagnostics.service.js';

const NOW = new Date('2026-08-04T15:30:00.000Z');

interface RedactionCase {
  name: string;
  input: string;
  expected: string;
}

const redactionFixtureDirectory = resolve(process.cwd(), 'src/services/fixtures/redact');

const loadRedactionCases = (): RedactionCase[] => {
  const files = readdirSync(redactionFixtureDirectory).filter((file) => {
    return file.endsWith('.json');
  });

  if (files.length === 0) {
    throw new Error(`redaction fixture directory is empty: ${redactionFixtureDirectory}`);
  }

  const cases: RedactionCase[] = [];
  const seen = new Map<string, string>();

  for (const file of files) {
    const fileCases = JSON.parse(
      readFileSync(resolve(redactionFixtureDirectory, file), 'utf8'),
    ) as unknown;

    if (!Array.isArray(fileCases) || fileCases.length === 0) {
      throw new Error(`redaction fixture file has no cases: ${file}`);
    }

    for (const value of fileCases) {
      const testCase = value as RedactionCase;

      if (typeof testCase.name !== 'string' || testCase.name === '') {
        throw new Error(`redaction fixture case in ${file} has no name`);
      }

      const previous = seen.get(testCase.name);

      if (previous !== undefined) {
        throw new Error(
          `redaction fixture name ${JSON.stringify(testCase.name)} appears in both ${previous} and ${file}`,
        );
      }

      seen.set(testCase.name, file);
      cases.push(testCase);
    }
  }

  return cases;
};

function response(value: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(value),
    {
      status,
      headers: {'Content-Type': 'application/json'},
    },
  );
}

function dependencies(request: RequestFn): DiagnosticsDependencies & {
  request: ReturnType<typeof vi.fn<RequestFn>>;
  createObjectURL: ReturnType<typeof vi.fn<(blob: Blob) => string>>;
  revokeObjectURL: ReturnType<typeof vi.fn<(url: string) => void>>;
  anchor: HTMLAnchorElement;
  click: ReturnType<typeof vi.fn<() => void>>;
} {
  const anchor = document.createElement('a');
  const click = vi.spyOn(anchor, 'click') as unknown as ReturnType<typeof vi.fn<() => void>>;
  const createObjectURL = vi.fn<(blob: Blob) => string>().mockReturnValue('blob:diagnostics');
  const revokeObjectURL = vi.fn<(url: string) => void>();

  return {
    request: request as ReturnType<typeof vi.fn<RequestFn>>,
    now: () => NOW,
    browser: {
      createObjectURL,
      revokeObjectURL,
      createAnchor: () => anchor,
      appendAnchor: vi.fn(),
      removeAnchor: vi.fn(),
    },
    createObjectURL,
    revokeObjectURL,
    anchor,
    click,
  };
}

describe('diagnostics service', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('collects labeled sections in the required order with CSRF headers', async () => {
    const request = vi.fn<RequestFn>();

    request.mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url.endsWith('/api/mndw/diagnostics/export')) {
        return Promise.resolve(response({
          generatedAt: '2026-08-04T15:29:00Z',
          mndwd: {logTail: 'ready'},
          plugins: [
            {
              pluginId: 'alpha',
              generatedAt: '2026-08-04T15:28:00Z',
              data: {status: 'ready', cpuRrd: {data: [{v: 1}]}},
              errors: [],
            },
            {
              pluginId: 'beta',
              filePresent: false,
              errors: ['missing diagnostics file'],
            },
          ],
        }));
      }

      if (url.endsWith('/api/mndw/rci-session/capability')) {
        return Promise.resolve(response({controller: {support: 'supported'}}));
      }

      throw new Error(`unexpected endpoint: ${url}`);
    });

    const deps = dependencies(request);

    await downloadDiagnostics(deps);

    expect(request).toHaveBeenCalledTimes(2);

    expect(request.mock.calls[0]?.[1]).toEqual({method: 'POST', headers: {'X-Mndw-Csrf': '1'}});
    expect(request.mock.calls[1]?.[1]).toEqual({headers: {'X-Mndw-Csrf': '1'}});

    const url = deps.createObjectURL.mock.calls[0]?.[0];
    const report = await url?.text();

    expect(report).toContain('mndwd diagnostics');
    expect(report).toContain('persistent rci-session capability');
    expect(report).not.toContain('mwsd nodes');
    expect(report?.indexOf('mndwd diagnostics')).toBeLessThan(
      report?.indexOf('persistent rci-session capability') ?? 0,
    );
    expect(report).toContain('alpha');
    expect(report).toContain('beta');
    expect(report).toContain('cpuRrd');
    expect(report).toContain('missing diagnostics file');
    expect(report).toContain(
      '## browser content security policy violations\n{\n  "violations": [],\n  "dropped": 0\n}',
    );
    expect(report?.indexOf('persistent rci-session capability')).toBeLessThan(
      report?.indexOf('browser content security policy violations') ?? 0,
    );
  });

  it('prints the violations of the page without a request and redacts them', async () => {
    const request = vi.fn<RequestFn>().mockImplementation(() => Promise.resolve(response({})));
    const deps = dependencies(request);

    deps.cspViolations = () => ({
      violations: [{blocked: 'eval', source: '/plugins/x/index.js', plugin: 'x', count: 2, token: 'abc'}],
      dropped: 3,
    });

    await downloadDiagnostics(deps);

    const report = await deps.createObjectURL.mock.calls[0]?.[0].text();

    expect(request).toHaveBeenCalledTimes(2);
    expect(report).toContain('"blocked": "eval"');
    expect(report).toContain('"plugin": "x"');
    expect(report).toContain('"count": 2');
    expect(report).toContain('"dropped": 3');
    expect(report).toContain('"token": "[REDACTED]"');
    expect(report).not.toContain('abc');
  });

  it('keeps other sections when one endpoint fails', async () => {
    const request = vi.fn<RequestFn>();

    request.mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url.endsWith('/api/mndw/rci-session/capability')) {
        throw new Error('connection refused');
      }

      if (url.endsWith('/api/mndw/diagnostics/export')) {
        return Promise.resolve(response({plugins: [{pluginId: 'alpha', data: {status: 'ready'}, errors: []}]}));
      }

      throw new Error(`unexpected endpoint: ${url}`);
    });

    const deps = dependencies(request);

    await downloadDiagnostics(deps);

    const report = await deps.createObjectURL.mock.calls[0]?.[0].text();

    expect(report).toContain('persistent rci-session capability');
    expect(report).toContain('request failed: connection refused');
    expect(report).toContain('alpha');
    expect(report).not.toContain('mwsd nodes');
  });

  it('redacts secret values while preserving diagnostic fields', () => {
    const report = formatDiagnosticsReport(
      [
        {
          title: 'diagnostics',
          value: {
            password: 'DO_NOT_EXPORT',
            token: 'DO_NOT_EXPORT',
            has_token: true,
            session_cookie: null,
            credState: 'absent',
            status: 'ready',
            path: '/tmp/mwsd',
          },
        },
      ],
      NOW,
    );

    expect(report).not.toContain('DO_NOT_EXPORT');
    expect(report).toContain('"has_token": true');
    expect(report).toContain('"session_cookie": null');
    expect(report).toContain('"credState": "absent"');
    expect(report).toContain('"status": "ready"');
    expect(report).toContain('/tmp/mwsd');
  });

  it('hides fields named like secrets and keeps the log lines after a redacted header', () => {
    const report = formatDiagnosticsReport(
      [
        {
          title: 'diagnostics',
          value: {
            'access_token': 'made-up-token-123',
            'Proxy-Authorization': 'Bearer made-up-token-123',
            'headers': {Cookie: 'session=made-up-cookie; theme=dark'},
            'logTail': 'Cookie: session=made-up-cookie; theme=dark\nLATEST_MARKER',
            'token_count': 5,
          },
        },
      ],
      NOW,
    );

    expect(report).not.toContain('made-up-token-123');
    expect(report).not.toContain('theme=dark');
    expect(report).toContain(String.raw`"logTail": "Cookie: [REDACTED]\nLATEST_MARKER"`);
    expect(report).toContain('"token_count": 5');
  });

  it('uses a timestamped text download and revokes its object URL', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(response({ready: true}));
    const deps = dependencies(request);

    await downloadDiagnostics(deps);

    expect(deps.createObjectURL).toHaveBeenCalledTimes(1);
    expect(deps.anchor.download).toBe('mndw-diagnostics-20260804-153000.txt');
    expect(deps.click).toHaveBeenCalledTimes(1);
    expect(deps.revokeObjectURL).toHaveBeenCalledWith('blob:diagnostics');

    const blob = deps.createObjectURL.mock.calls[0]?.[0];

    expect(blob?.type).toBe('text/plain;charset=utf-8');
  });

  it('redacts long failure text before cutting it', () => {
    const longError = `${'x'.repeat(4072)} Bearer made-up-token-123456789 rest`;
    const report = formatDiagnosticsReport([{title: 'diagnostics', error: longError}], NOW);

    expect(report).toContain('Bearer [REDACTED] rest');
    expect(report).not.toContain('made-up-token');
  });

  it('redacts long endpoint failure messages before cutting them', async () => {
    const request = vi.fn<RequestFn>().mockRejectedValue(
      new Error(`${'x'.repeat(4072)} Bearer made-up-token-123456789 rest`),
    );
    const deps = dependencies(request);

    await downloadDiagnostics(deps);

    const report = await deps.createObjectURL.mock.calls[0]?.[0].text();

    expect(report).toContain('Bearer [REDACTED] rest');
    expect(report).not.toContain('made-up-token');
  });

  it('reports a 401 from each diagnostics endpoint', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(response({}, 401));
    const report = vi.fn();
    const deps = dependencies(request);

    await downloadDiagnostics(deps, {sessionGuard: () => report});

    expect(report).toHaveBeenCalledTimes(2);
  });
});

describe('diagnostics redaction fixtures', () => {
  it.each(loadRedactionCases())('redacts $name', (testCase) => {
    const report = formatDiagnosticsReport([{title: 'diagnostics', error: testCase.input}], NOW);

    expect(report).toBe(
      `MNDW diagnostics\nGenerated at: ${NOW.toISOString()}\n\n## diagnostics\nrequest failed: ${testCase.expected}\n`,
    );
  });
});
