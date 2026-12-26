import {createHash} from 'node:crypto';

const ENFORCED_DIRECTIVES = [
  'frame-ancestors \'self\'',
  'object-src \'none\'',
  'base-uri \'none\'',
  'form-action \'self\'',
  'worker-src \'self\' blob:',
  'script-src \'self\' \'wasm-unsafe-eval\'',
] as const;

export const CONTENT_SECURITY_POLICY_ENFORCE = ENFORCED_DIRECTIVES.join('; ');
export const CONTENT_SECURITY_POLICY_FRAME_ANCESTORS = ENFORCED_DIRECTIVES[0];
export const CONTENT_SECURITY_POLICY_ENFORCE_WITHOUT_FRAME_ANCESTORS = ENFORCED_DIRECTIVES.slice(1).join('; ');
export const CONTENT_SECURITY_POLICY_REPORT_ONLY = [
  'connect-src \'self\'',
  'img-src \'self\' data: blob:',
  'font-src \'self\' data:',
  'media-src \'self\' data: blob:',
  'style-src \'self\' \'unsafe-inline\'',
  'frame-src \'self\'',
].join('; ');

export interface ContentSecurityPolicyHeaders {
  readonly enforced: string;
  readonly reportOnly: string;
}

function hasScriptSource(attributes: string): boolean {
  for (const match of attributes.matchAll(/(?:^|\s)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g)) {
    if (match[1]?.toLowerCase() === 'src') {
      return true;
    }
  }

  return false;
}

function appendHashes(policy: string, hashes: readonly string[]): string {
  return hashes.length === 0 ? policy : `${policy} ${hashes.join(' ')}`;
}

export function inlineScriptHashes(html: string): string[] {
  const normalizedHtml = html.replace(/\r\n?/g, '\n');
  const hashes: string[] = [];

  for (const match of normalizedHtml.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attributes = match[1] ?? '';

    if (hasScriptSource(attributes)) {
      continue;
    }

    const body = match[2] ?? '';
    const digest = createHash('sha256')
      .update(body)
      .digest('base64');

    hashes.push(`'sha256-${digest}'`);
  }

  return hashes;
}

export function contentSecurityPolicyHeaders(options: {
  readonly html: string;
  readonly scriptSources: readonly string[];
}): ContentSecurityPolicyHeaders {
  const scriptSources = options.scriptSources.length === 0 ? '' : ` ${options.scriptSources.join(' ')}`;
  const scriptHashes = inlineScriptHashes(options.html);

  return {
    enforced: appendHashes(`${CONTENT_SECURITY_POLICY_ENFORCE}${scriptSources}`, scriptHashes),
    reportOnly: CONTENT_SECURITY_POLICY_REPORT_ONLY,
  };
}
