// @vitest-environment happy-dom
import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type SvgIconCheck, type SvgIconRefusal, checkSvgIcon} from './svg-icon-check.js';

const FIXTURE_DIRECTORY = resolve(process.cwd(), 'src/runtime/fixtures/mgmt/menu-svg');
const ROOT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">';
const VALID = `${ROOT}<path d="M0 0"/></svg>`;

interface ExpectedFixture {
  file: string;
  accepted: boolean;
  reason?: string;
}

type AcceptedCase = [string, string, boolean?];

const expectedFixtures = JSON.parse(
  readFileSync(resolve(FIXTURE_DIRECTORY, 'expected.json'), 'utf8'),
) as ExpectedFixture[];

const verdictOf = (result: SvgIconCheck): {accepted: boolean; reason?: string} => {
  return result.accepted ? {accepted: true} : {accepted: false, reason: result.reason};
};

const check = (source: string | Uint8Array): SvgIconCheck => {
  return checkSvgIcon(typeof source === 'string' ? new TextEncoder().encode(source) : source);
};

const withContent = (content: string): string => `${ROOT}${content}</svg>`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('shared example files', () => {
  it('lists every file once, and lists no file that is missing', () => {
    const listed = expectedFixtures.map((entry) => entry.file);

    expect(new Set(listed).size).toBe(listed.length);

    const onDisk = ['valid', 'invalid'].flatMap((kind) => {
      return readdirSync(resolve(FIXTURE_DIRECTORY, kind))
        .filter((name) => name.endsWith('.svg'))
        .map((name) => `${kind}/${name}`);
    });

    expect([...listed].sort()).toEqual([...onDisk].sort());
  });

  it.each(expectedFixtures)('$file gives the verdict and reason of the daemon', (entry) => {
    const bytes = new Uint8Array(readFileSync(resolve(FIXTURE_DIRECTORY, entry.file)));
    const expected = entry.accepted ? {accepted: true} : {accepted: false, reason: entry.reason};

    expect(verdictOf(check(bytes))).toEqual(expected);
  });
});

describe('refusals', () => {
  const cases: [string, string | Uint8Array, SvgIconRefusal][] = [
    ['empty input', '', 'not-svg'],
    ['a byte order mark only', '\ufeff', 'not-svg'],
    ['only an XML declaration and a comment', '<?xml version="1.0"?><!-- a -->', 'not-svg'],
    ['a mask attribute on a mask', withContent('<mask id="a" mask="url(#b)"/>'), 'nested-reference'],
    ['a clip path inside a mask', withContent('<mask id="a"><path clip-path="url(#b)"/></mask>'), 'nested-reference'],
    ['a backslash', withContent('<path fill="u\\72l(https://example.test/)"/>'), 'external-reference'],
    ['image()', withContent('<path fill="image(url(#a))"/>'), 'external-reference'],
    ['cross-fade()', withContent('<path fill="cross-fade(red, blue)"/>'), 'external-reference'],
    ['var()', withContent('<path fill="var(--x)"/>'), 'external-reference'],
    ['a function name after a space', withContent('<path fill="rgb (1,2,3)"/>'), 'external-reference'],
    ['a dotted capital I in @import', withContent('<path fill="@\u0130mport"/>'), 'external-reference'],
    ['an uppercase X in a character reference', withContent('<title>&#X41;</title>'), 'not-xml'],
    ['a comment that ends a comment in HTML', withContent('<!--><img src=x>-->'), 'unsafe-markup'],
    ['a comment starting with a dash', withContent('<!--- note -->'), 'unsafe-markup'],
    ['an element in desc', withContent('<desc><g/></desc>'), 'unsafe-markup'],
    [
      'a prefixed SVG element in title',
      withContent('<title><s:g xmlns:s="http://www.w3.org/2000/svg"/></title>'),
      'unsafe-markup',
    ],
    ['no space between attributes of a child', withContent('<path d="M0 0"fill="none"/>'), 'not-xml'],
    ['a viewBox with a double comma', ROOT.replace('0 0 24 24', '0,,0 24 24') + '</svg>', 'no-viewbox'],
    ['a viewBox that overflows', ROOT.replace('0 0 24 24', '0 0 1e999 24') + '</svg>', 'no-viewbox'],
    ['an XML declaration after white space', `\n<?xml version="1.0"?>${VALID}`, 'processing-instruction'],
    ['a bad version in a misplaced declaration', ` <?xml version="2.0"?>${VALID}`, 'not-xml'],
    ['a declaration with an attribute out of order', `<?xml standalone="yes" version="1.0"?>${VALID}`, 'not-xml'],
    ['an element before a malformed tail', withContent('<style/><path>'), 'element-not-allowed'],
    ['a prefix that is not declared on an element', withContent('<h:g/>'), 'element-not-allowed'],
    [
      'a prefix that is not declared on xlink:href',
      withContent('<linearGradient xlink:href="#a"/>'),
      'foreign-attribute',
    ],
    [
      'two prefixes for xlink on one attribute',
      ROOT.replace('>', ' xmlns:a="http://www.w3.org/1999/xlink" xmlns:b="http://www.w3.org/1999/xlink">')
      + '<linearGradient a:href="#x" b:href="#x"/></svg>',
      'not-xml',
    ],
    ['an entity that is not defined', withContent('<title>&nbsp;</title>'), 'not-xml'],
    ['a character reference to a control character', withContent('<title>&#0;</title>'), 'not-xml'],
    ['a character reference past the last code point', withContent('<title>&#x110000;</title>'), 'not-xml'],
    ['a closing sequence of CDATA in text', withContent('<title>]]></title>'), 'not-xml'],
    ['an unescaped < in an attribute value', withContent('<path d="a<b"/>'), 'not-xml'],
    ['an end tag that does not match', withContent('<g></path></g>'), 'not-xml'],
    ['a name with two colons', withContent('<a:b:c/>'), 'not-xml'],
    ['a prefix with a letter outside the XML 1.0 name tables', withContent('<g xmlns:\u00aaa="urn:x"/>'), 'not-xml'],
    ['a prefix starting with U+0132', withContent('<g xmlns:\u0132a="urn:x"/>'), 'not-xml'],
    ['a prefix starting with U+00B7', withContent('<g xmlns:\u00b7a="urn:x"/>'), 'not-xml'],
    ['a comment with a double dash inside', withContent('<!-- a -- b -->'), 'not-xml'],
    ['an unterminated comment', withContent('<!-- a'), 'not-xml'],
    ['an unterminated directive', '<!DOCTYPE svg [<!ENTITY a "b">', 'not-xml'],
    ['an empty directive', withContent('<!>'), 'not-xml'],
    ['a processing instruction before text in the root', `${ROOT}<?a b?>x`, 'processing-instruction'],
  ];

  it.each(cases)('%s', (_name, source, reason) => {
    expect(verdictOf(check(source))).toEqual({accepted: false, reason});
  });

  it('refuses bytes over the size limit before reading them', () => {
    expect(verdictOf(check(new Uint8Array(8193).fill(0xff)))).toEqual({accepted: false, reason: 'too-large'});
  });
});

describe('accepted files', () => {
  const cases: AcceptedCase[] = [
    ['a namespace declaration whose prefix starts with on', withContent('<g xmlns:one="urn:x"/>')],
    ['a viewBox with an exponent and commas', ROOT.replace('0 0 24 24', ' -1.5e1,.5 , 24.0,2E1 ') + '</svg>'],
    ['the allowed functions', withContent('<path fill="rgb(1,2,3)" transform="translate(1 2) rotate(45)"/>')],
    ['a mask and a clip path used outside a definition', withContent('<path mask="url(#a)" clip-path="url(#b)"/>')],
    ['a plain comment', withContent('<!-- plain note -->')],
    ['an empty comment', withContent('<!---->')],
    ['a closing sequence of CDATA in an attribute value', withContent('<path d="M0 0]]>"/>')],
    ['a viewBox with carriage returns', ROOT.replace('0 0 24 24', '0\r0\r24\r24') + '</svg>'],
    ['a viewBox with carriage return and line feed', ROOT.replace('0 0 24 24', '0\r\n0\r\n24\r\n24') + '</svg>'],
    [
      'a namespace prefix rebound on a child and restored after it ends',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:a="http://www.w3.org/1999/xlink" viewBox="0 0 24 24"><g xmlns:a="urn:other"></g><linearGradient a:href="#x"/></svg>',
    ],
    ['a prefix starting with U+0131', withContent('<g xmlns:\u0131a="urn:x"/>'), true],
    ['a prefix with U+00B7 as its second character', withContent('<g xmlns:a\u00b7="urn:x"/>'), true],
    ['a comment before the root', `<!-- note -->\n${VALID}\n<!-- end -->\n`],
    ['a character reference in text', withContent('<title>&#x41;&amp;&lt;</title>')],
    ['a declaration with encoding and standalone', `<?xml version="1.0" encoding="UTF-8" standalone="no"?>${VALID}`],
    [
      'href beside xlink:href',
      withContent('<linearGradient id="a" href="#b" xmlns:x="http://www.w3.org/1999/xlink" x:href="#b"/>'),
    ],
    ['a start tag closed with white space', withContent('<g\n  id="a"\t></g\n>')],
  ];

  it.each(cases)('%s', (_name, source, scannerOnly = false) => {
    if (scannerOnly) {
      vi.spyOn(DOMParser.prototype, 'parseFromString').mockReturnValue(
        new DOMParser().parseFromString(VALID, 'image/svg+xml'),
      );
    }

    expect(verdictOf(check(source))).toEqual({accepted: true});
  });
});

describe('the browser parser as the last gate', () => {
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

  it('keeps the daemon reason when the file breaks a daemon rule', () => {
    const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString');

    expect(verdictOf(check(withContent('<script/>')))).toEqual({accepted: false, reason: 'element-not-allowed'});
    expect(parseSpy).not.toHaveBeenCalled();
  });
});
