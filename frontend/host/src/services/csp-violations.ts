const MAX_VIOLATIONS = 50;
const MAX_TEXT = 200;

// Extension scripts raise their own reports in the page; they say nothing about mndw or its plugins. A browser may
// give the full address or, for an address that is not http(s), only the scheme without the colon.
const EXTENSION_SCHEMES = new Set(['chrome-extension', 'moz-extension', 'safari-web-extension']);

// Addresses with an origin; the origin is all a report keeps of another site.
const ORIGIN_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

const PLUGIN_PATH = /^\/(?:plugins|user-plugins)\/([^/]+)\//;

export interface CspViolationEventLike {
  blockedURI: string;
  effectiveDirective: string;
  violatedDirective?: string;
  disposition: string;
  sourceFile: string;
  lineNumber: number;
}

export interface CspViolation {
  disposition: 'enforce' | 'report';
  directive: string;
  blocked: string;
  source: string;
  line: number;
  plugin?: string;
  count: number;
  firstSeen: string;
}

export interface CspViolationSnapshot {
  violations: CspViolation[];
  dropped: number;
}

interface ParsedAddress {
  protocol: string;
  origin: string;
  path: string;
}

function cut(text: string): string {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

// A keyword (`eval`, `inline`, `wasm-eval`) is not an address.
function parseAddress(text: string, ownOrigin: string): ParsedAddress | undefined {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text) && !text.startsWith('/')) {
    return undefined;
  }

  let url: URL;

  try {
    url = new URL(text, ownOrigin);
  } catch {
    return undefined;
  }

  return {protocol: url.protocol, origin: url.origin, path: url.pathname};
}

/**
 * Our own address keeps its path, without the query and the fragment. Any other address is cut to its origin: the
 * path of an outside address can hold a secret (`https://api.example.org/bot<token>/...`).
 */
function reduceAddress(text: string, ownOrigin: string): string {
  const parsed = parseAddress(text, ownOrigin);

  if (parsed === undefined) {
    return cut(text);
  }

  if (!ORIGIN_PROTOCOLS.has(parsed.protocol)) {
    // `data:` and `blob:` addresses can carry the content itself.
    return cut(parsed.protocol);
  }

  return cut(parsed.origin === ownOrigin ? parsed.path : parsed.origin);
}

function isExtension(text: string, ownOrigin: string): boolean {
  if (EXTENSION_SCHEMES.has(text.toLowerCase())) {
    return true;
  }

  const parsed = parseAddress(text, ownOrigin);

  return parsed !== undefined && EXTENSION_SCHEMES.has(parsed.protocol.slice(0, -1));
}

function pluginName(text: string, ownOrigin: string): string | undefined {
  const parsed = parseAddress(text, ownOrigin);

  if (parsed?.origin !== ownOrigin) {
    return undefined;
  }

  const name = PLUGIN_PATH.exec(parsed.path)?.[1];

  if (name === undefined) {
    return undefined;
  }

  try {
    return cut(decodeURIComponent(name));
  } catch {
    return cut(name);
  }
}

/** Keeps the browser's content security policy reports of the open page, bounded and without secrets. */
export class CspViolationLog {
  private readonly entries = new Map<string, CspViolation>();
  private dropped = 0;

  constructor(
    private readonly ownOrigin: () => string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public record(event: CspViolationEventLike): void {
    const ownOrigin = this.ownOrigin();

    if (isExtension(event.blockedURI, ownOrigin) || isExtension(event.sourceFile, ownOrigin)) {
      return;
    }

    const blocked = reduceAddress(event.blockedURI, ownOrigin);
    const source = event.sourceFile === '' ? '' : reduceAddress(event.sourceFile, ownOrigin);
    const disposition = event.disposition === 'report' ? 'report' : 'enforce';
    const directive = cut(event.effectiveDirective || event.violatedDirective || '');
    const line = Number.isFinite(event.lineNumber) ? event.lineNumber : 0;
    const plugin = pluginName(event.sourceFile, ownOrigin) ?? pluginName(event.blockedURI, ownOrigin);
    const key = JSON.stringify([disposition, directive, blocked, source, line, plugin ?? '']);
    const known = this.entries.get(key);

    if (known !== undefined) {
      known.count += 1;

      return;
    }

    if (this.entries.size >= MAX_VIOLATIONS) {
      this.dropped += 1;

      return;
    }

    const violation: CspViolation = {
      disposition,
      directive,
      blocked,
      source,
      line,
      count: 1,
      firstSeen: this.now().toISOString(),
    };

    if (plugin !== undefined) {
      violation.plugin = plugin;
    }

    this.entries.set(key, violation);
  }

  public snapshot(): CspViolationSnapshot {
    return {
      violations: [...this.entries.values()].map((violation) => ({...violation})),
      dropped: this.dropped,
    };
  }
}

/** The log of this page; `csp-startup` feeds it. */
export const cspViolationLog = new CspViolationLog(() => globalThis.location?.origin ?? '');

export function installCspViolationListener(target: EventTarget, log: CspViolationLog = cspViolationLog): void {
  target.addEventListener(
    'securitypolicyviolation',
    (event) => {
      log.record(event as unknown as CspViolationEventLike);
    },
  );
}
