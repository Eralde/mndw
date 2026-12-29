// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type SvgIconCheck, checkSvgIcon} from './svg-icon-check.js';

const FIXTURE_DIRECTORY = resolve(process.cwd(), 'src/runtime/fixtures/mgmt/menu-svg');
const VALID = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0"/></svg>';

interface ExpectedFixture {
  file: string;
  accepted: boolean;
  reason?: string;
}

const expectedFixtures = JSON.parse(
  readFileSync(resolve(FIXTURE_DIRECTORY, 'expected.json'), 'utf8'),
) as ExpectedFixture[];

const verdictOf = (result: SvgIconCheck): {accepted: boolean; reason?: string} => {
  return result.accepted ? {accepted: true} : {accepted: false, reason: result.reason};
};

const check = (source: string): SvgIconCheck => checkSvgIcon(new TextEncoder().encode(source));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the check with the browser parser as its last gate', () => {
  it.each(expectedFixtures)('$file gives the verdict and reason of the daemon', (entry) => {
    const bytes = new Uint8Array(readFileSync(resolve(FIXTURE_DIRECTORY, entry.file)));
    const expected = entry.accepted ? {accepted: true} : {accepted: false, reason: entry.reason};

    expect(verdictOf(checkSvgIcon(bytes))).toEqual(expected);
  });

  it('refuses a name the daemon accepts but the browser cannot read', () => {
    const source = VALID.replace('<path', '<g xmlns:\u00b7a="urn:x"/><path');

    expect(verdictOf(check(source))).toEqual({accepted: false, reason: 'not-xml'});
  });

  it('refuses a file the browser reports as not well-formed', () => {
    const broken = new DOMParser().parseFromString(
      '<svg xmlns="http://www.w3.org/2000/svg"><path></svg>',
      'image/svg+xml',
    );

    vi.spyOn(DOMParser.prototype, 'parseFromString').mockReturnValue(broken);

    expect(verdictOf(check(VALID))).toEqual({accepted: false, reason: 'not-xml'});
  });

  it('refuses a file when the browser throws', () => {
    vi.spyOn(DOMParser.prototype, 'parseFromString').mockImplementation(() => {
      throw new Error('boom');
    });

    expect(verdictOf(check(VALID))).toEqual({accepted: false, reason: 'not-xml'});
  });

  it('does not touch the page', () => {
    const before = document.documentElement.outerHTML;

    check(VALID);

    expect(document.documentElement.outerHTML).toBe(before);
  });
});
