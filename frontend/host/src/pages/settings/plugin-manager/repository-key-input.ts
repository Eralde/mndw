const COMMENT_PREFIX = 'untrusted comment:';
// `mndw repo keygen` prints the device line as `<address>#ed25519:<key>`.
const DEVICE_LINE = /^([^\s#]+)#ed25519:(\S+)$/;

export interface KeyInput {
  publicKey: string;
  /** The address from a device line; it wins over what the address field held. */
  address: string | undefined;
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The public key (and, for a device line, the address) the setting sends, from what the user pasted: the key line, the
 * text of the usign `.pub` file (a comment line, then the key line), or the device line from `mndw repo keygen`.
 * Anything else goes on unchanged for the daemon to refuse, which names the field.
 */
export function parseKeyInput(text: string): KeyInput {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const deviceLine = lines.length === 1 ? DEVICE_LINE.exec(lines[0] ?? '') : null;

  if (deviceLine !== null) {
    return {publicKey: decoded(deviceLine[2] ?? ''), address: deviceLine[1]};
  }

  if (lines.length === 2 && lines[0]?.startsWith(COMMENT_PREFIX) === true) {
    return {publicKey: lines[1] ?? '', address: undefined};
  }

  return {publicKey: lines.join('\n'), address: undefined};
}
