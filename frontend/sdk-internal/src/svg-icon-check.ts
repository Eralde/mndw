/**
 * Check of an SVG menu icon, for the host (an uploaded menu icon, a plugin's own icon) and for `mndw validate` and
 * `mndw pack`. It follows the rules of the daemon's checker (`daemon/mndwd/internal/svgcheck`) and never accepts a file
 * the daemon refuses. Broken markup can receive another reason, and namespace prefixes must use ASCII here.
 *
 * The bytes are read as text by a small scanner for the part of XML an icon needs. The scanner is the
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

/** XML names are scanned as ASCII; non-ASCII namespace prefixes are refused even when the daemon accepts them. */
const NAME = /[A-Za-z_:][A-Za-z0-9_:.-]*/y;
/** `<?xml ...?>` at the very start: version 1.0, then UTF-8, then standalone yes or no; nothing else. */
const XML_DECLARATION =
  /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])[Uu][Tt][Ff]-8\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(["'])(?:yes|no)\3)?[ \t\r\n]*\?>/;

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

// Go's `strings.ToLower` maps U+0130 to a plain "i"; JavaScript gives "i" and a combining dot.
const lowerLikeGo = (value: string): string => {
  return Array.from(value, (character) => character === '\u0130' ? 'i' : character.toLowerCase()).join('');
};

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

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
    const kind = this.text[this.position + 1];

    if (this.text[this.position] !== '<') {
      const data = this.readData(null);

      if (this.stack.length === 0 && !/^[ \t\r\n]*$/.test(data)) {
        refuse('not-xml');
      }
    } else if (kind === '/') {
      this.readEndTag();
    } else if (kind === '?') {
      this.readInstruction();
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

  private readName(): string {
    NAME.lastIndex = this.position;

    const name = NAME.exec(this.text)?.[0] ?? refuse('not-xml');

    this.position += name.length;

    // A name ends before a space or markup; another character, such as a letter outside ASCII, belongs to no name.
    return /^[ \t\r\n=/>]?$/.test(this.text[this.position] ?? '') ? name : refuse('not-xml');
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

  private readInstruction(): void {
    const declaration = this.position === 0 ? XML_DECLARATION.exec(this.text) : null;

    if (declaration === null) {
      return refuse(this.position === 0 && /^<\?xml[ \t\r\n]/.test(this.text) ? 'not-xml' : 'processing-instruction');
    }

    this.position = declaration[0].length;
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

    refuse('doctype');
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
