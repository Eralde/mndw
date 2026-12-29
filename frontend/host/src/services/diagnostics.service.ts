import {cspViolationLog} from './csp-violations.js';
import {fetchWithDeadline} from './pristine-fetch.js';
import {HostApiError, type RestClientOptions, createRestClient} from './rest.js';

const MAX_FAILURE_TEXT = 4096;
const CSP_SECTION_TITLE = 'browser content security policy violations';

const ENDPOINTS = [
  {title: 'mndwd diagnostics', path: '/api/mndw/diagnostics/export', method: 'POST'},
  {title: 'persistent rci-session capability', path: '/api/mndw/rci-session/capability'},
] as const;

// The same rule as mndwd's internal/redact package; change both together.
const REDACTED = '[REDACTED]';

// ASCII spaces only, as Go's [[:space:]]: `\s` would also take a no-break space, and the two copies would differ.
const SPACE = String.raw`[\t\n\v\f\r ]`;
const NOT_SPACE = String.raw`[^\t\n\v\f\r ]`;

// A quote may close the name, also an escaped one when the line quotes a JSON text (`\"token\":`), and spaces may
// stand around the sign.
const SECRET_SEPARATOR = String.raw`(\\?["']?${SPACE}*[=:]${SPACE}*)`;

// A header value has several words (`Bearer <token>`, `a=b; c=d`), so everything up to the end of the line goes.
const HEADER_SECRET = new RegExp(
  String.raw`(authorization|cookie|x-ndma-tkn)` + SECRET_SEPARATOR + `${NOT_SPACE}.*`,
  'gis',
);

// A quoted value ends at its closing quote; a scheme word belongs to the value (`access_token: Bearer <token>`). A
// marker from an earlier pass is a whole value: mndwd has already redacted the text this report runs the rule on
// again, and an unquoted `[redacted],"user":"bob"` would otherwise lose everything up to the next space.
const VALUE_SECRET = new RegExp(
  String.raw`(password|passwd|token|secret)` + SECRET_SEPARATOR
    + String.raw`((?:(?:bearer|basic)${SPACE}+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|${NOT_SPACE}+))`,
  'gis',
);

const BARE_CREDENTIAL = new RegExp(String.raw`\b(bearer|basic)${SPACE}+(${NOT_SPACE}+)`, 'gi');
const TOKEN_CREDENTIAL_CHARS = /^[A-Za-z0-9._~+\/-]+=*$/;

const SECRET_NAMES = ['authorization', 'cookie', 'x-ndma-tkn', 'password', 'passwd', 'token', 'secret'];

export type RequestFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface DiagnosticsSection {
  title: string;
  value?: unknown;
  error?: string;
}

export interface DownloadBrowser {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  createAnchor(): HTMLAnchorElement;
  appendAnchor(anchor: HTMLAnchorElement): void;
  removeAnchor(anchor: HTMLAnchorElement): void;
}

export interface DiagnosticsDependencies {
  request: RequestFn;
  now: () => Date;
  browser: DownloadBrowser;
  cspViolations?: () => unknown;
}

const defaultBrowser: DownloadBrowser = {
  createObjectURL: (blob) => {
    return globalThis.URL.createObjectURL(blob);
  },
  revokeObjectURL: (url) => {
    globalThis.URL.revokeObjectURL(url);
  },
  createAnchor: () => {
    return document.createElement('a');
  },
  appendAnchor: (anchor) => {
    document.body.appendChild(anchor);
  },
  removeAnchor: (anchor) => {
    anchor.remove();
  },
};

const defaultDependencies: DiagnosticsDependencies = {
  request: fetchWithDeadline,
  now: () => new Date(),
  browser: defaultBrowser,
};

/** Collects diagnostics and downloads one redacted plaintext report. */
export async function downloadDiagnostics(
  dependencies: DiagnosticsDependencies = defaultDependencies,
  restOptions: RestClientOptions = {},
): Promise<void> {
  const settled = await Promise.allSettled(
    ENDPOINTS.map(async (endpoint) => {
      const init: RequestInit & {csrf?: boolean} = {};

      if ('method' in endpoint) {
        init.method = endpoint.method;
      } else {
        init.csrf = true;
      }

      const rest = createRestClient(
        dependencies.request,
        (message, code, detail, status) => new HostApiError(message, code, detail, status),
        restOptions,
      );

      return await rest.request(endpoint.path, init);
    }),
  );
  const sections: DiagnosticsSection[] = settled.map((result, index) => {
    const endpoint = ENDPOINTS[index];

    if (result.status === 'fulfilled') {
      return {title: endpoint.title, value: result.value};
    }

    return {title: endpoint.title, error: errorMessage(result.reason)};
  });

  // Read from the page itself: no request, and the section is printed when empty, so "nothing was blocked" shows.
  sections.push({
    title: CSP_SECTION_TITLE,
    value: (dependencies.cspViolations ?? (() => cspViolationLog.snapshot()))(),
  });

  const generatedAt = dependencies.now();
  const report = formatDiagnosticsReport(sections, generatedAt);
  const blob = new Blob([report], {type: 'text/plain;charset=utf-8'});
  const objectURL = dependencies.browser.createObjectURL(blob);
  let anchor: HTMLAnchorElement | undefined;
  let appended = false;

  try {
    anchor = dependencies.browser.createAnchor();
    anchor.href = objectURL;
    anchor.download = `mndw-diagnostics-${formatFilenameTimestamp(generatedAt)}.txt`;
    anchor.hidden = true;

    dependencies.browser.appendAnchor(anchor);

    appended = true;

    anchor.click();
  } finally {
    if (anchor !== undefined && appended) {
      dependencies.browser.removeAnchor(anchor);
    }

    dependencies.browser.revokeObjectURL(objectURL);
  }
}

/** Formats report sections deterministically for tests and support tooling. */
export function formatDiagnosticsReport(
  sections: readonly DiagnosticsSection[],
  generatedAt: Date,
): string {
  const lines = ['MNDW diagnostics', `Generated at: ${generatedAt.toISOString()}`, ''];

  for (const section of sections) {
    lines.push(`## ${section.title}`);

    if (section.error !== undefined) {
      // Hide secrets before cutting: a cut inside a credential would leave its start readable.
      lines.push(`request failed: ${limitText(redactText(section.error))}`);
    } else {
      const formatted = JSON.stringify(section.value, redactJSONValue, 2);

      lines.push(formatted === undefined ? 'undefined' : formatted);
    }

    lines.push('');
  }

  // Redaction runs on the values, before they are printed: in the printed JSON a multi-line string such as the
  // daemon's log tail is one line, and a header rule would hide everything after its first header.
  return lines.join('\n');
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function limitText(value: string): string {
  return value.length > MAX_FAILURE_TEXT ? `${value.slice(0, MAX_FAILURE_TEXT)}…` : value;
}

function redactJSONValue(key: string, value: unknown): unknown {
  // Secret fields hide credentials while flags remain useful diagnostic data.
  if (key !== '' && isSecretName(key) && typeof value !== 'boolean' && value !== null) {
    return REDACTED;
  }

  return typeof value === 'string' ? redactText(value) : value;
}

function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();

  return SECRET_NAMES.some((secret) => {
    return lower.endsWith(secret);
  });
}

// Require token-safe characters plus a shape unlike ordinary prose such as "basic settings".
function isTokenCredential(value: string): boolean {
  if (value.length < 6 || !TOKEN_CREDENTIAL_CHARS.test(value)) {
    return false;
  }

  let uppercase = 0;
  let lowercase = 0;
  const hasDigitOrPunctuation = /[0-9._~+\/=-]/.test(value);

  for (const character of value) {
    if (/[A-Z]/.test(character)) {
      uppercase += 1;
    } else if (/[a-z]/.test(character)) {
      lowercase += 1;
    }
  }

  return hasDigitOrPunctuation || (uppercase >= 2 && lowercase >= 2) || value.length >= 24;
}

// Line by line: the separator may span spaces, so a name at the end of one line would take the next line's word.
function redactText(text: string): string {
  return text
    .split('\n')
    .map(redactLine)
    .join('\n');
}

function redactLine(line: string): string {
  // Headers go first: the one-value rule would otherwise take a header name as its value and leave the credential.
  const redacted = line
    .replace(HEADER_SECRET, `$1$2${REDACTED}`)
    .replace(
      VALUE_SECRET,
      (match: string, name: string, sign: string, value: string) => {
        // `bad token: } at line 3` names a piece of syntax: no real token is punctuation only.
        if (name.toLowerCase() === 'token' && !/[\p{L}\p{Nd}]/u.test(value)) {
          return match;
        }

        return `${name}${sign}${REDACTED}`;
      },
    );

  return redacted.replace(
    BARE_CREDENTIAL,
    (match: string, scheme: string, value: string) => {
      // JSON closing punctuation can be attached when a bare value appears in a serialized name/value pair.
      const credential = value.replace(/["'{}\[\](),;]+$/, '');

      if (!isTokenCredential(credential)) {
        return match;
      }

      return `${scheme} ${REDACTED}${value.slice(credential.length)}`;
    },
  );
}

function formatFilenameTimestamp(date: Date): string {
  const pad = (value: number): string => {
    return String(value).padStart(2, '0');
  };

  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}
