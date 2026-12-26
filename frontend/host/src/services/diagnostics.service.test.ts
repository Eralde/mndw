// @vitest-environment happy-dom
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
  type DiagnosticsDependencies,
  type RequestFn,
  downloadDiagnostics,
  formatDiagnosticsReport,
} from './diagnostics.service.js';

const NOW = new Date('2026-08-04T15:30:00.000Z');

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
            har: [{name: 'Authorization', value: 'Bearer abc123'}],
          },
        },
      ],
      NOW,
    );

    expect(report).not.toContain('DO_NOT_EXPORT');
    expect(report).toContain('"has_token": true');
    expect(report).toContain('"session_cookie": null');
    expect(report).toContain('"value": "Bearer [REDACTED]"');
    expect(report).toContain('"credState": "absent"');
    expect(report).toContain('"status": "ready"');
    expect(report).toContain('/tmp/mwsd');
  });

  // The same rule as mndwd's internal/redact table; these rows mirror its cases.
  it.each([
    ['bearer', 'Authorization: Bearer abc123', 'Authorization: [REDACTED]'],
    ['basic', 'Authorization: Basic dXNlcjpwYXNz', 'Authorization: [REDACTED]'],
    ['bare bearer', 'diagnostic: Bearer abc123 expired', 'diagnostic: Bearer [REDACTED] expired'],
    ['bare basic', 'Basic dXNlcjpwYXNz', 'Basic [REDACTED]'],
    ['bare mixed-case scheme', 'bEaReR abc123', 'bEaReR [REDACTED]'],
    [
      'HAR authorization value',
      '{"name":"Authorization","value":"Bearer abc123"}',
      '{"name":"Authorization","value":"Bearer [REDACTED]"}',
    ],
    ['tail after authorization header', 'Bearer abc123 request failed', 'Bearer [REDACTED] request failed'],
    ['basic settings prose', 'basic settings', 'basic settings'],
    ['bearer authentication prose', 'Bearer authentication required', 'Bearer authentication required'],
    ['basic title-case prose', 'Basic Settings', 'Basic Settings'],
    ['invalid credential characters', 'Bearer abc$123', 'Bearer abc$123'],
    ['cookie', 'Cookie: a=b; c=d', 'Cookie: [REDACTED]'],
    ['router session token', 'X-Ndma-Tkn: 0123abcd', 'X-Ndma-Tkn: [REDACTED]'],
    [
      'header in JSON inside a quoted string',
      String.raw`body="{\"authorization\":\"Bearer abc123\"}"`,
      String.raw`body="{\"authorization\":[REDACTED]`,
    ],
    [
      'JSON inside a quoted string',
      String.raw`{"msg":"req","body":"{\"token\":\"abc123\"}"}`,
      String.raw`{"msg":"req","body":"{\"token\":[REDACTED]`,
    ],
    ['scheme word before the value', 'access_token: Bearer abc123 expired', 'access_token: [REDACTED] expired'],
    [
      'twice: the marker of an earlier pass',
      '{"level":"info","token":[redacted],"user":"bob","msg":"login ok"}',
      '{"level":"info","token":[REDACTED],"user":"bob","msg":"login ok"}',
    ],
    ['no-break space inside a value', 'token=abc def', 'token=[REDACTED]'],
    ['ideographic space after a header', 'Cookie:　a=b', 'Cookie:[REDACTED]'],
    [
      'header name as another name\'s value',
      'bad token: Authorization: Bearer abc123',
      'bad token: [REDACTED] [REDACTED]',
    ],
    ['double-quoted value with a space', 'password="two words" user=bob', 'password=[REDACTED] user=bob'],
    ['name not right before the sign', 'token_count: 5', 'token_count: 5'],
    ['token of punctuation only', 'bad token: } at line 3', 'bad token: } at line 3'],
  ])('redacts %s in failure text', (_name, text, want) => {
    const report = formatDiagnosticsReport([{title: 'diagnostics', error: text}], NOW);

    expect(report).toContain(`request failed: ${want}\n`);
  });

  it('hides fields named like secrets and keeps the log lines after a redacted header', () => {
    const report = formatDiagnosticsReport(
      [
        {
          title: 'diagnostics',
          value: {
            'access_token': 'abc123',
            'Proxy-Authorization': 'Bearer abc123',
            'headers': {Cookie: 'a=b; c=d'},
            'logTail': 'Cookie: a=b; c=d\nLATEST_MARKER',
            'token_count': 5,
          },
        },
      ],
      NOW,
    );

    expect(report).not.toContain('abc123');
    expect(report).not.toContain('c=d');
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

  it('reports a 401 from each diagnostics endpoint', async () => {
    const request = vi.fn<RequestFn>().mockResolvedValue(response({}, 401));
    const report = vi.fn();
    const deps = dependencies(request);

    await downloadDiagnostics(deps, {sessionGuard: () => report});

    expect(report).toHaveBeenCalledTimes(2);
  });
});
