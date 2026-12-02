/** Converts CRLF pairs to LF without changing any other character. */
export function toLf(text: string): string {
  return text.replaceAll('\r\n', '\n');
}

/** Converts CRLF bytes to LF while preserving every other byte. */
export function toLfBuffer(contents: Buffer): Buffer {
  const text = contents.toString('latin1');
  const normalized = toLf(text);

  if (normalized === text) {
    return contents;
  }

  return Buffer.from(normalized, 'latin1');
}

/** Returns whether bytes begin with a POSIX interpreter directive. */
export function hasShebang(contents: Buffer): boolean {
  return contents.length >= 2 && contents[0] === 0x23 && contents[1] === 0x21;
}
