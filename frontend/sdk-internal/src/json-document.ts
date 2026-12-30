const MAX_JSON_DEPTH = 256;

/** A JSON object repeated one member name at the same level. */
export class DuplicateJsonKeyError extends SyntaxError {
  public readonly key: string;

  public readonly path: string;

  constructor(source: string, key: string, path: string) {
    super(`${source}: ${JSON.stringify(key)} is written twice${path === '' ? '' : ` at ${path}`}`);

    this.name = 'DuplicateJsonKeyError';
    this.key = key;
    this.path = path;
  }
}

class JsonKeyScanner {
  private index = 0;

  constructor(private readonly text: string, private readonly source: string) {}

  public scan(): void {
    this.scanValue('', 0);
  }

  private scanValue(path: string, depth: number): void {
    this.skipWhitespace();

    const character = this.text[this.index];

    if (character === '{') {
      this.assertDepth(path, depth);
      this.scanObject(path, depth + 1);

      return;
    }

    if (character === '[') {
      this.assertDepth(path, depth);
      this.scanArray(path, depth + 1);

      return;
    }

    if (character === '"') {
      this.scanString();

      return;
    }

    this.scanPrimitive();
  }

  private scanObject(path: string, depth: number): void {
    this.index += 1;

    const seen = new Set<string>();

    for (;;) {
      this.skipWhitespace();

      if (this.text[this.index] === '}') {
        this.index += 1;

        return;
      }

      const key = this.scanString();

      if (seen.has(key)) {
        throw new DuplicateJsonKeyError(this.source, key, path);
      }

      seen.add(key);
      this.skipWhitespace();

      this.index += 1;

      this.scanValue(this.appendPath(path, key), depth);
      this.skipWhitespace();

      if (this.text[this.index] === ',') {
        this.index += 1;
      } else {
        this.index += 1;

        return;
      }
    }
  }

  private scanArray(path: string, depth: number): void {
    this.index += 1;

    let item = 0;

    for (;;) {
      this.skipWhitespace();

      if (this.text[this.index] === ']') {
        this.index += 1;

        return;
      }

      this.scanValue(`${path}[${item}]`, depth);

      item += 1;

      this.skipWhitespace();

      if (this.text[this.index] === ',') {
        this.index += 1;
      } else {
        this.index += 1;

        return;
      }
    }
  }

  private scanString(): string {
    const start = this.index;

    this.index += 1;

    while (this.index < this.text.length) {
      const character = this.text[this.index];

      if (character === '"') {
        this.index += 1;

        return JSON.parse(this.text.slice(start, this.index)) as string;
      }

      if (character === '\\') {
        this.index += 2;
        continue;
      }

      this.index += 1;
    }

    throw new SyntaxError(`${this.source}: unterminated JSON string`);
  }

  private scanPrimitive(): void {
    while (
      this.index < this.text.length
      && !',]} \n\r\t'.includes(this.text[this.index] ?? '\0')
    ) {
      this.index += 1;
    }
  }

  private skipWhitespace(): void {
    while (' \n\r\t'.includes(this.text[this.index] ?? '\0')) {
      this.index += 1;
    }
  }

  private assertDepth(path: string, depth: number): void {
    if (depth >= MAX_JSON_DEPTH) {
      throw new SyntaxError(`${this.source}: JSON nesting exceeds ${MAX_JSON_DEPTH} levels at ${path || '$'}`);
    }
  }

  private appendPath(path: string, key: string): string {
    return /^[A-Za-z_$][\w$]*$/u.test(key)
      ? (path === '' ? key : `${path}.${key}`)
      : `${path}[${JSON.stringify(key)}]`;
  }
}

/** Parses JSON after a small token scanner rejects repeated object member names. */
export function parseJsonDocument(text: string, source: string): unknown {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    throw new SyntaxError(`${source}: ${message}`);
  }

  new JsonKeyScanner(text, source).scan();

  return parsed;
}
