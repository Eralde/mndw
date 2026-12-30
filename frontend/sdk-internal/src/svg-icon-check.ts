/**
 * Check of an SVG menu icon, for the host (an uploaded menu icon, a plugin's own icon) and for `mndw validate` and
 * `mndw pack`. It follows the daemon's checker (`daemon/mndwd/internal/svgcheck`) rule by rule and in the same order, so
 * every side gives the same first reason; the daemon checks again on write.
 *
 * The bytes are read as text by a small scanner that mirrors Go's `encoding/xml` token by token. The scanner is the
 * authority. A browser can add a last gate (`parses`): it stands for the browser's own XML parser, which must be able
 * to read the file before the browser can draw it. Node has no such parser, so the CLI passes none.
 */

export const SVG_ICON_MAX_BYTES = 8192;
export const SVG_ICON_MAX_DEPTH = 32;
export const SVG_ICON_MAX_ELEMENTS = 512;

export type SvgIconRefusal =
  | 'too-large'
  | 'not-utf8'
  | 'not-xml'
  | 'not-svg'
  | 'doctype'
  | 'processing-instruction'
  | 'element-not-allowed'
  | 'event-attribute'
  | 'external-reference'
  | 'foreign-attribute'
  | 'attribute-not-allowed'
  | 'no-viewbox'
  | 'too-deep'
  | 'too-many-elements'
  | 'nested-reference'
  | 'unsafe-markup';

export type SvgIconCheck = {accepted: true} | {accepted: false; reason: SvgIconRefusal};

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

const ALLOWED_ELEMENTS = new Set([
  'g',
  'defs',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'clipPath',
  'mask',
  'linearGradient',
  'radialGradient',
  'stop',
  'title',
  'desc',
]);

const ALLOWED_ATTRIBUTES = new Set([
  'id',
  'viewBox',
  'version',
  'fx',
  'fy',
  'clipPathUnits',
  'maskUnits',
  'maskContentUnits',
  'width',
  'height',
  'preserveAspectRatio',
  'd',
  'x',
  'y',
  'x1',
  'x2',
  'y1',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'points',
  'transform',
  'fill',
  'fill-rule',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'opacity',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
  'clip-path',
  'clip-rule',
  'mask',
  'href',
]);

const ALLOWED_FUNCTIONS = new Set([
  'url',
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'translate',
  'scale',
  'rotate',
  'skewx',
  'skewy',
  'matrix',
]);

const CHARACTER_REFERENCE = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(?:lt|gt|amp|apos|quot));/y;
const NAMED_ENTITIES: Readonly<Record<string, string>> = {lt: '<', gt: '>', amp: '&', apos: '\'', quot: '"'};

// Go removes characters `unicode.IsSpace` knows; JavaScript's `\s` differs (U+0085 and U+FEFF).
const GO_SPACE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g;

// Go's `encoding/xml` checks names against the XML 1.0 (4th edition) tables, not against the Unicode letter classes.
// Each entry is a hex code point or a first-last hex range.
const parseRanges = (lines: readonly string[]): number[] => {
  return lines
    .join(' ')
    .split(' ')
    .flatMap((token) => {
      const [first = '', last = first] = token.split('-');

      return [parseInt(first, 16), parseInt(last, 16)];
    });
};

const NAME_START_RANGES = parseRanges([
  '3a 41-5a 5f 61-7a c0-d6 d8-f6 f8-131 134-13e 141-148 14a-17e 180-1c3 1cd-1f0 1f4-1f5 1fa-217 250-2a8',
  '2bb-2c1 386 388-38a 38c 38e-3a1 3a3-3ce 3d0-3d6 3da 3dc 3de 3e0 3e2-3f3 401-40c 40e-44f 451-45c',
  '45e-481 490-4c4 4c7-4c8 4cb-4cc 4d0-4eb 4ee-4f5 4f8-4f9 531-556 559 561-586 5d0-5ea 5f0-5f2 621-63a',
  '641-64a 671-6b7 6ba-6be 6c0-6ce 6d0-6d3 6d5 6e5-6e6 905-939 93d 958-961 985-98c 98f-990 993-9a8',
  '9aa-9b0 9b2 9b6-9b9 9dc-9dd 9df-9e1 9f0-9f1 a05-a0a a0f-a10 a13-a28 a2a-a30 a32-a33 a35-a36 a38-a39',
  'a59-a5c a5e a72-a74 a85-a8b a8d a8f-a91 a93-aa8 aaa-ab0 ab2-ab3 ab5-ab9 abd ae0 b05-b0c b0f-b10',
  'b13-b28 b2a-b30 b32-b33 b36-b39 b3d b5c-b5d b5f-b61 b85-b8a b8e-b90 b92-b95 b99-b9a b9c b9e-b9f',
  'ba3-ba4 ba8-baa bae-bb5 bb7-bb9 c05-c0c c0e-c10 c12-c28 c2a-c33 c35-c39 c60-c61 c85-c8c c8e-c90',
  'c92-ca8 caa-cb3 cb5-cb9 cde ce0-ce1 d05-d0c d0e-d10 d12-d28 d2a-d39 d60-d61 e01-e2e e30 e32-e33',
  'e40-e45 e81-e82 e84 e87-e88 e8a e8d e94-e97 e99-e9f ea1-ea3 ea5 ea7 eaa-eab ead-eae eb0 eb2-eb3 ebd',
  'ec0-ec4 f40-f47 f49-f69 10a0-10c5 10d0-10f6 1100 1102-1103 1105-1107 1109 110b-110c 110e-1112 113c',
  '113e 1140 114c 114e 1150 1154-1155 1159 115f-1161 1163 1165 1167 1169 116d-116e 1172-1173 1175 119e',
  '11a8 11ab 11ae-11af 11b7-11b8 11ba 11bc-11c2 11eb 11f0 11f9 1e00-1e9b 1ea0-1ef9 1f00-1f15 1f18-1f1d',
  '1f20-1f45 1f48-1f4d 1f50-1f57 1f59 1f5b 1f5d 1f5f-1f7d 1f80-1fb4 1fb6-1fbc 1fbe 1fc2-1fc4 1fc6-1fcc',
  '1fd0-1fd3 1fd6-1fdb 1fe0-1fec 1ff2-1ff4 1ff6-1ffc 2126 212a-212b 212e 2180-2182 3007 3021-3029',
  '3041-3094 30a1-30fa 3105-312c 4e00-9fa5 ac00-d7a3',
]);

const NAME_PART_RANGES = parseRanges([
  '2d-2e 30-39 b7 2d0-2d1 300-345 360-361 387 483-486 591-5a1 5a3-5b9 5bb-5bd 5bf 5c1-5c2 5c4 640',
  '64b-652 660-669 670 6d6-6e4 6e7-6e8 6ea-6ed 6f0-6f9 901-903 93c 93e-94d 951-954 962-963 966-96f',
  '981-983 9bc 9be-9c4 9c7-9c8 9cb-9cd 9d7 9e2-9e3 9e6-9ef a02 a3c a3e-a42 a47-a48 a4b-a4d a66-a71',
  'a81-a83 abc abe-ac5 ac7-ac9 acb-acd ae6-aef b01-b03 b3c b3e-b43 b47-b48 b4b-b4d b56-b57 b66-b6f',
  'b82-b83 bbe-bc2 bc6-bc8 bca-bcd bd7 be7-bef c01-c03 c3e-c44 c46-c48 c4a-c4d c55-c56 c66-c6f c82-c83',
  'cbe-cc4 cc6-cc8 cca-ccd cd5-cd6 ce6-cef d02-d03 d3e-d43 d46-d48 d4a-d4d d57 d66-d6f e31 e34-e3a',
  'e46-e4e e50-e59 eb1 eb4-eb9 ebb-ebc ec6 ec8-ecd ed0-ed9 f18-f19 f20-f29 f35 f37 f39 f3e-f3f f71-f84',
  'f86-f8b f90-f95 f97 f99-fad fb1-fb7 fb9 20d0-20dc 20e1 3005 302a-302f 3031-3035 3099-309a 309d-309e',
  '30fc-30fe',
]);

interface QualifiedName {
  space: string;
  local: string;
}

interface Attribute {
  name: QualifiedName;
  value: string;
}

interface StartTag {
  name: QualifiedName;
  attributes: Attribute[];
  empty: boolean;
  separated: boolean;
}

interface OpenedElement {
  name: QualifiedName;
  attributes: Attribute[];
  frame: Frame;
}

interface Frame {
  raw: QualifiedName;
  local: string;
  namespaces: Map<string, string>;
}

class Refused extends Error {
  public readonly reason: SvgIconRefusal;

  constructor(reason: SvgIconRefusal) {
    super(reason);

    this.reason = reason;
  }
}

const refuse = (reason: SvgIconRefusal): never => {
  throw new Refused(reason);
};

const isXmlSpace = (character: string | undefined): boolean => {
  return character === ' ' || character === '\t' || character === '\r' || character === '\n';
};

const isXmlCharacter = (codePoint: number): boolean => {
  return codePoint === 0x09
    || codePoint === 0x0a
    || codePoint === 0x0d
    || codePoint >= 0x20 && codePoint <= 0xd7ff
    || codePoint >= 0xe000 && codePoint <= 0xfffd
    || codePoint >= 0x10000 && codePoint <= 0x10ffff;
};

const isNameByte = (character: string): boolean => {
  return /^[A-Za-z0-9_:.-]$/.test(character);
};

const inRanges = (ranges: readonly number[], codePoint: number): boolean => {
  for (let index = 0; index < ranges.length; index += 2) {
    if (codePoint >= (ranges[index] ?? 0) && codePoint <= (ranges[index + 1] ?? 0)) {
      return true;
    }
  }

  return false;
};

const isName = (name: string): boolean => {
  const codePoints = Array.from(name, (character) => character.codePointAt(0) ?? 0);

  return codePoints.length > 0
    && inRanges(NAME_START_RANGES, codePoints[0] ?? 0)
    && codePoints.slice(1).every((codePoint) => {
      return inRanges(NAME_START_RANGES, codePoint) || inRanges(NAME_PART_RANGES, codePoint);
    });
};

// Go's `strings.ToLower` maps U+0130 to a plain "i"; JavaScript gives "i" and a combining dot.
const lowerLikeGo = (value: string): string => {
  return Array.from(value, (character) => character === '\u0130' ? 'i' : character.toLowerCase()).join('');
};

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Go's `procInst`: finds `param="value"` in the text of a processing instruction, without much care. */
const procInst = (param: string, text: string): string => {
  const needle = `${param}=`;
  let index = 0;
  let separator = '';

  while (index < text.length) {
    const rest = text.slice(index);
    const found = rest.indexOf(needle);

    if (found < 0 || needle.length + found >= rest.length) {
      return '';
    }

    index += needle.length + found + 1;

    const quote = rest[needle.length + found];

    if (quote === '\'' || quote === '"') {
      separator = quote;
      break;
    }
  }

  if (separator === '') {
    return '';
  }

  const end = text.indexOf(separator, index);

  return end < 0 ? '' : text.slice(index, end);
};

interface DeclarationAttribute {
  name: string;
  value: string;
}

const nextDeclarationAttribute = (
  instruction: string,
  cursor: {position: number},
  requireSpace: boolean,
): DeclarationAttribute | null => {
  let spaceSeen = false;

  while (cursor.position < instruction.length && isXmlSpace(instruction[cursor.position])) {
    spaceSeen = true;
    cursor.position++;
  }

  if (requireSpace && !spaceSeen || cursor.position === instruction.length) {
    return null;
  }

  const nameStart = cursor.position;

  while (cursor.position < instruction.length && /^[A-Za-z]$/.test(instruction[cursor.position] ?? '')) {
    cursor.position++;
  }

  if (nameStart === cursor.position) {
    return null;
  }

  const name = instruction.slice(nameStart, cursor.position);

  while (cursor.position < instruction.length && isXmlSpace(instruction[cursor.position])) {
    cursor.position++;
  }

  if (instruction[cursor.position] !== '=') {
    return null;
  }

  cursor.position++;

  while (cursor.position < instruction.length && isXmlSpace(instruction[cursor.position])) {
    cursor.position++;
  }

  const quote = instruction[cursor.position];

  if (quote !== '\'' && quote !== '"') {
    return null;
  }

  cursor.position++;

  const valueStart = cursor.position;
  const valueEnd = instruction.indexOf(quote, valueStart);

  if (valueEnd < 0) {
    return null;
  }

  cursor.position = valueEnd + 1;

  return {name, value: instruction.slice(valueStart, valueEnd)};
};

const atDeclarationEnd = (instruction: string, position: number): boolean => {
  let index = position;

  while (index < instruction.length && isXmlSpace(instruction[index])) {
    index++;
  }

  return index === instruction.length;
};

/** The XML declaration may say version 1.0, then UTF-8, then standalone yes or no; nothing else. */
const validXmlDeclaration = (instruction: string): boolean => {
  const cursor = {position: 0};
  const version = nextDeclarationAttribute(instruction, cursor, false);

  if (version?.name !== 'version' || version.value !== '1.0') {
    return false;
  }

  if (atDeclarationEnd(instruction, cursor.position)) {
    return true;
  }

  let attribute = nextDeclarationAttribute(instruction, cursor, true);

  if (attribute === null) {
    return false;
  }

  if (attribute.name === 'encoding') {
    if (attribute.value.toLowerCase() !== 'utf-8') {
      return false;
    }

    if (atDeclarationEnd(instruction, cursor.position)) {
      return true;
    }

    attribute = nextDeclarationAttribute(instruction, cursor, true);

    if (attribute === null) {
      return false;
    }
  }

  return attribute.name === 'standalone' && (attribute.value === 'yes' || attribute.value === 'no')
    && atDeclarationEnd(instruction, cursor.position);
};

/** A comment an HTML parser could read as markup: it holds `<` or `>`, or starts with `-`. */
const safeComment = (comment: string): boolean => !/[<>]/.test(comment) && !comment.startsWith('-');

const isNamespaceDeclaration = (name: QualifiedName): boolean => {
  return name.local === 'xmlns' && name.space === '' || name.space === 'xmlns';
};

/** A CSS function other than the ones an icon needs; `image-set()` and others load a file without `url()`. */
const hasDisallowedFunction = (value: string): boolean => {
  for (let position = 0; position < value.length; position++) {
    if (value[position] !== '(') {
      continue;
    }

    let start = position;

    while (start > 0 && /^[A-Za-z0-9_-]$/.test(value[start - 1] ?? '')) {
      start--;
    }

    if (!ALLOWED_FUNCTIONS.has(asciiLower(value.slice(start, position)))) {
      return true;
    }
  }

  return false;
};

const isExternalReference = (attribute: Attribute): boolean => {
  const {name, value} = attribute;

  if (name.local === 'href' && (name.space === '' || name.space === XLINK_NAMESPACE) && !value.startsWith('#')) {
    return true;
  }

  if (value.includes('\\') || hasDisallowedFunction(value)) {
    return true;
  }

  const reduced = lowerLikeGo(value.replace(GO_SPACE, ''));

  for (const marker of ['javascript:', 'data:', '@import', 'expression(']) {
    if (reduced.includes(marker)) {
      return true;
    }
  }

  for (let position = 0;;) {
    const index = reduced.indexOf('url(', position);

    if (index < 0) {
      return false;
    }

    position = index + 'url('.length;

    if (reduced[position] !== '#') {
      return true;
    }

    position++;
  }
};

const isNumber = (text: string): boolean => /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(text);

const validViewBox = (value: string): boolean => {
  const trimmed = value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');

  if (trimmed === '' || trimmed.startsWith(',') || trimmed.endsWith(',')) {
    return false;
  }

  if (trimmed.replace(/[ \t\r\n]/g, '').includes(',,')) {
    return false;
  }

  const parts = trimmed.split(/[ \t\r\n,]+/).filter((part) => part !== '');

  if (parts.length !== 4 || !parts.every(isNumber)) {
    return false;
  }

  const numbers = parts.map(Number);

  return numbers.every(Number.isFinite) && (numbers[2] ?? 0) > 0 && (numbers[3] ?? 0) > 0;
};

const isAllowedAttribute = (attribute: Attribute): boolean => {
  const {name} = attribute;

  if (isNamespaceDeclaration(name)) {
    return true;
  }

  if (name.space === XLINK_NAMESPACE) {
    return name.local === 'href';
  }

  if (name.space === XML_NAMESPACE) {
    return name.local === 'lang' || name.local === 'space';
  }

  return name.space === '' && ALLOWED_ATTRIBUTES.has(name.local);
};

const isDefinition = (local: string): boolean => local === 'mask' || local === 'clipPath';

/** Go's `translate`: an element name gets the default namespace; unbound prefixes stay as written. */
const translate = (name: QualifiedName, isElement: boolean, namespaces: ReadonlyMap<string, string>): QualifiedName => {
  let space = name.space;

  if (space === 'xmlns' || space === '' && !isElement) {
    return name;
  }

  if (space === 'xml') {
    space = XML_NAMESPACE;
  } else if (space === '' && name.local === 'xmlns') {
    return name;
  }

  return {space: namespaces.get(space) ?? space, local: name.local};
};

class Scanner {
  private position = 0;
  private elements = 0;
  private rootSeen = false;
  private viewBoxSeen = false;
  private readonly stack: Frame[] = [];
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  public run(): void {
    while (this.position < this.text.length) {
      this.readToken();
    }

    if (!this.rootSeen) {
      refuse('not-svg');
    }

    if (this.stack.length !== 0) {
      refuse('not-xml');
    }

    if (!this.viewBoxSeen) {
      refuse('no-viewbox');
    }
  }

  private readToken(): void {
    const tokenStart = this.position;
    const kind = this.text[this.position + 1];

    if (this.text[this.position] !== '<') {
      const data = this.readData(null);

      if (this.stack.length === 0 && !/^[ \t\r\n]*$/.test(data)) {
        refuse('not-xml');
      }
    } else if (kind === '/') {
      this.readEndTag();
    } else if (kind === '?') {
      this.readInstruction(tokenStart);
    } else if (kind === '!') {
      this.readMarkup();
    } else {
      this.position++;

      this.readElement();
    }
  }

  /** A start tag, with the rules for elements in the order the daemon applies them. */
  private readElement(): void {
    const {stack} = this;
    const tag = this.readStartTag();
    const element = this.openElement(tag, stack);
    const isRoot = stack.length === 0;

    if (isRoot && this.rootSeen) {
      refuse('not-xml');
    }

    this.checkElement(element, tag.separated);
    this.elements++;

    if (this.elements > SVG_ICON_MAX_ELEMENTS) {
      refuse('too-many-elements');
    }

    if (stack.length + 1 > SVG_ICON_MAX_DEPTH) {
      refuse('too-deep');
    }

    const insideDefinition = isDefinition(element.name.local) || stack.some((entry) => isDefinition(entry.local));

    this.checkAttributes(element.attributes, insideDefinition);

    if (isRoot) {
      const viewBox = element.attributes.find(
        (attribute) => attribute.name.space === '' && attribute.name.local === 'viewBox',
      );

      this.rootSeen = true;
      this.viewBoxSeen = viewBox !== undefined && validViewBox(viewBox.value);
    }

    if (!tag.empty) {
      stack.push(element.frame);
    }
  }

  /** Reads text up to `<` (quote is null) or up to the closing quote of an attribute value. */
  private readData(quote: string | null): string {
    const {text} = this;
    let output = '';
    let segmentStart = this.position;
    let ended = false;

    const flush = (end: number): void => {
      output += text.slice(segmentStart, end).replace(/\r\n?/g, '\n');
    };

    while (this.position < text.length) {
      const character = text[this.position];

      if (character === '&') {
        flush(this.position);

        CHARACTER_REFERENCE.lastIndex = this.position;

        const match = CHARACTER_REFERENCE.exec(text);

        if (match === null) {
          return refuse('not-xml');
        }

        output += this.decodeReference(match);
        this.position += match[0].length;
        segmentStart = this.position;

        continue;
      }

      if (
        quote === null && character === '>' && this.position - 2 >= segmentStart
        && text.startsWith(']]', this.position - 2)
      ) {
        return refuse('not-xml');
      }

      if (character === '<') {
        if (quote !== null) {
          return refuse('not-xml');
        }

        break;
      }

      if (quote !== null && character === quote) {
        ended = true;

        break;
      }

      this.position++;
    }

    flush(this.position);

    if (quote !== null) {
      if (!ended) {
        return refuse('not-xml');
      }

      this.position++;
    }

    for (const character of output) {
      if (!isXmlCharacter(character.codePointAt(0) ?? 0)) {
        return refuse('not-xml');
      }
    }

    return output;
  }

  private decodeReference(match: RegExpExecArray): string {
    const hex = match[1];
    const decimal = match[2];

    if (hex === undefined && decimal === undefined) {
      return NAMED_ENTITIES[match[0].slice(1, -1)] ?? '';
    }

    const value = hex === undefined ? parseInt(decimal ?? '', 10) : parseInt(hex, 16);

    if (!(value <= 0x10ffff)) {
      return refuse('not-xml');
    }

    // Go turns a surrogate into U+FFFD, which is a legal character.
    return value >= 0xd800 && value <= 0xdfff ? '\ufffd' : String.fromCodePoint(value);
  }

  private skipSpace(): void {
    while (isXmlSpace(this.text[this.position])) {
      this.position++;
    }
  }

  /** Go's `name`: a run of name bytes (any non-ASCII character counts), then the name check. */
  private readName(): string {
    const start = this.position;
    let position = start;

    while (position < this.text.length) {
      const codePoint = this.text.codePointAt(position) ?? 0;

      if (codePoint < 0x80 && !isNameByte(String.fromCharCode(codePoint))) {
        break;
      }

      position += codePoint > 0xffff ? 2 : 1;
    }

    this.position = position;

    const name = this.text.slice(start, position);

    return isName(name) ? name : refuse('not-xml');
  }

  /** Go's `nsname`: at most one colon, with text on both sides, makes a prefix. */
  private readQName(): QualifiedName {
    const name = this.readName();
    const parts = name.split(':');

    if (parts.length > 2) {
      return refuse('not-xml');
    }

    const [space, local] = parts;

    if (parts.length === 2 && space !== '' && local !== '') {
      return {space: space ?? '', local: local ?? ''};
    }

    return {space: '', local: name};
  }

  private readEndTag(): void {
    this.position += 2;

    const name = this.readQName();

    this.skipSpace();

    if (this.text[this.position] !== '>') {
      refuse('not-xml');
    }

    this.position++;

    const frame = this.stack.pop();

    if (frame?.raw.local !== name.local || frame.raw.space !== name.space) {
      refuse('not-xml');
    }
  }

  private readInstruction(tokenStart: number): void {
    this.position += 2;

    const target = this.readName();

    this.skipSpace();

    const end = this.text.indexOf('?>', this.position);

    if (end < 0) {
      refuse('not-xml');
    }

    const instruction = this.text.slice(this.position, end);

    this.position = end + 2;

    if (target === 'xml') {
      const version = procInst('version', instruction);
      const encoding = procInst('encoding', instruction);

      if (version !== '' && version !== '1.0' || encoding !== '' && encoding.toLowerCase() !== 'utf-8') {
        refuse('not-xml');
      }
    }

    if (tokenStart !== 0 || target !== 'xml') {
      refuse('processing-instruction');
    }

    if (!validXmlDeclaration(instruction)) {
      refuse('not-xml');
    }
  }

  /** A comment, a CDATA section or a directive. */
  private readMarkup(): void {
    const {text} = this;

    if (text.startsWith('<!--', this.position)) {
      const start = this.position + 4;
      const dashes = text.indexOf('--', start);

      if (dashes < 0 || text[dashes + 2] !== '>') {
        refuse('not-xml');
      }

      this.position = dashes + 3;

      if (!safeComment(text.slice(start, dashes))) {
        refuse('unsafe-markup');
      }

      return;
    }

    if (text[this.position + 2] === '-' || text[this.position + 2] === '[') {
      refuse('not-xml');
    }

    this.skipDirective();
    refuse('doctype');
  }

  /** Go's reading of `<!...>`: quotes and nested `<` `>` are balanced, comments inside are skipped. */
  private skipDirective(): void {
    const {text} = this;
    let index = this.position + 3;
    let quote = '';
    let depth = 0;

    if (index > text.length) {
      refuse('not-xml');
    }

    const next = (): string => {
      if (index >= text.length) {
        return refuse('not-xml');
      }

      return text[index++] ?? '';
    };

    for (;;) {
      let character = next();

      if (quote === '' && character === '>' && depth === 0) {
        break;
      }

      for (let again = true; again;) {
        again = false;

        if (character === quote) {
          quote = '';
        } else if (quote !== '') {
          // Inside quotes nothing is special.
        } else if (character === '\'' || character === '"') {
          quote = character;
        } else if (character === '>') {
          depth--;
        } else if (character === '<') {
          let comment = true;

          for (const expected of '!--') {
            character = next();

            if (character !== expected) {
              depth++;
              comment = false;
              again = true;

              break;
            }
          }

          if (comment) {
            let first = '';
            let second = '';

            for (;;) {
              character = next();

              if (first === '-' && second === '-' && character === '>') {
                break;
              }

              first = second;
              second = character;
            }
          }
        }
      }
    }

    this.position = index;
  }

  private readStartTag(): StartTag {
    const name = this.readQName();
    const attributes: Attribute[] = [];
    let separated = true;
    let empty = false;

    for (;;) {
      const before = this.position;

      this.skipSpace();

      const spaceSeen = this.position > before;
      const character = this.text[this.position];

      if (character === undefined) {
        return refuse('not-xml');
      }

      if (character === '/') {
        if (this.text[this.position + 1] !== '>') {
          return refuse('not-xml');
        }

        this.position += 2;
        empty = true;

        break;
      }

      if (character === '>') {
        this.position++;

        break;
      }

      if (!spaceSeen) {
        separated = false;
      }

      const attributeName = this.readQName();

      this.skipSpace();

      if (this.text[this.position] !== '=') {
        return refuse('not-xml');
      }

      this.position++;

      this.skipSpace();

      const quote = this.text[this.position];

      if (quote !== '"' && quote !== '\'') {
        return refuse('not-xml');
      }

      this.position++;

      attributes.push({name: attributeName, value: this.readData(quote)});
    }

    return {name, attributes, empty, separated};
  }

  /** Binds the namespaces the tag declares, then resolves the names of the element and its attributes. */
  private openElement(tag: StartTag, stack: readonly Frame[]): OpenedElement {
    const parent = stack[stack.length - 1];
    const namespaces = new Map(parent?.namespaces);

    for (const attribute of tag.attributes) {
      if (attribute.name.space === 'xmlns') {
        namespaces.set(attribute.name.local, attribute.value);
      } else if (attribute.name.space === '' && attribute.name.local === 'xmlns') {
        namespaces.set('', attribute.value);
      }
    }

    const name = translate(tag.name, true, namespaces);
    const attributes = tag.attributes.map((attribute) => ({
      name: translate(attribute.name, false, namespaces),
      value: attribute.value,
    }));

    return {name, attributes, frame: {raw: tag.name, local: name.local, namespaces}};
  }

  /** The root must be an SVG `svg`, the rest must be allowed SVG elements outside `title` and `desc`. */
  private checkElement(element: OpenedElement, separated: boolean): void {
    const {name} = element;
    const {stack} = this;

    if (stack.length === 0) {
      if (name.local !== 'svg' || name.space !== SVG_NAMESPACE) {
        refuse('not-svg');
      }
    } else if (name.space !== SVG_NAMESPACE || !ALLOWED_ELEMENTS.has(name.local)) {
      refuse('element-not-allowed');
    }

    const parent = stack[stack.length - 1];

    if (parent?.local === 'title' || parent?.local === 'desc') {
      refuse('unsafe-markup');
    }

    if (!separated) {
      refuse('not-xml');
    }
  }

  private checkAttributes(attributes: readonly Attribute[], insideDefinition: boolean): void {
    const seen = new Set<string>();

    for (const attribute of attributes) {
      const {name} = attribute;
      const key = `${name.space}\n${name.local}`;

      if (seen.has(key)) {
        refuse('not-xml');
      }

      seen.add(key);

      const declaration = isNamespaceDeclaration(name);

      if (
        name.space === 'xmlns'
        && (attribute.value === '' || name.local === 'xml' || name.local === 'xmlns')
      ) {
        refuse('not-xml');
      }

      if (!declaration && lowerLikeGo(name.local).startsWith('on')) {
        refuse('event-attribute');
      }

      if (isExternalReference(attribute)) {
        refuse('external-reference');
      }

      if (!declaration && name.space !== '' && name.space !== XLINK_NAMESPACE && name.space !== XML_NAMESPACE) {
        refuse('foreign-attribute');
      }

      if (!isAllowedAttribute(attribute)) {
        refuse('attribute-not-allowed');
      }

      if (insideDefinition && name.space === '' && (name.local === 'mask' || name.local === 'clip-path')) {
        refuse('nested-reference');
      }
    }
  }
}

/** The last gate: true when the text can be read as an XML document. It is only looked at, never kept. */
export type SvgIconParses = (text: string) => boolean;

const gateAccepts = (parses: SvgIconParses | undefined, text: string): boolean => {
  if (parses === undefined) {
    return true;
  }

  try {
    return parses(text);
  } catch {
    return false;
  }
};

export const checkSvgIcon = (bytes: Uint8Array, parses?: SvgIconParses): SvgIconCheck => {
  if (bytes.length > SVG_ICON_MAX_BYTES) {
    return {accepted: false, reason: 'too-large'};
  }

  let text: string;

  try {
    text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  } catch {
    return {accepted: false, reason: 'not-utf8'};
  }

  if (text.toLowerCase().includes('<![cdata[')) {
    return {accepted: false, reason: 'unsafe-markup'};
  }

  // One BOM is allowed and ignored; a second one is text outside the root.
  const body = text.startsWith('\ufeff') ? text.slice(1) : text;

  try {
    new Scanner(body).run();
  } catch (error) {
    if (error instanceof Refused) {
      return {accepted: false, reason: error.reason};
    }

    throw error;
  }

  return gateAccepts(parses, body) ? {accepted: true} : {accepted: false, reason: 'not-xml'};
};
