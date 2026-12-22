export interface HiddenPassphraseInput {
  readonly isTTY: boolean;
  once(event: 'data', listener: (chunk: Buffer | string) => void): this;
  pause(): this;
  resume(): this;
  setRawMode(mode: boolean): this;
}

export interface PassphraseOptions {
  readonly input?: HiddenPassphraseInput;
  readonly output?: Pick<NodeJS.WritableStream, 'write'>;
  readonly env?: string | undefined;
}

type EscapeSequence = 'escape' | 'csi' | 'ss3' | 'osc' | 'osc-escape';

function consumeEscapeByte(sequence: EscapeSequence, byte: number): {
  readonly sequence: EscapeSequence | undefined;
  readonly consumed: boolean;
} {
  if (sequence === 'escape') {
    if (byte === 0x5b || byte === 0x5d || byte === 0x4f) {
      return {sequence: byte === 0x5b ? 'csi' : byte === 0x5d ? 'osc' : 'ss3', consumed: true};
    }

    return {sequence: undefined, consumed: false};
  }

  if (sequence === 'csi' || sequence === 'ss3') {
    return {sequence: byte >= 0x40 && byte <= 0x7e ? undefined : sequence, consumed: true};
  }

  if (sequence === 'osc') {
    return {sequence: byte === 0x07 ? undefined : byte === 0x1b ? 'osc-escape' : 'osc', consumed: true};
  }

  return {sequence: byte === 0x5c ? undefined : byte === 0x1b ? 'osc-escape' : 'osc', consumed: true};
}

async function readRawInputLine(input: HiddenPassphraseInput): Promise<string> {
  const passphrase: number[] = [];
  let escapeSequence: EscapeSequence | undefined;

  while (true) {
    const nextChunk = new Promise<Buffer | string>((resolve) => {
      input.once('data', resolve);
    });

    input.resume();

    const chunk = await nextChunk;

    for (const byte of Buffer.from(chunk)) {
      if (byte === 3 || byte === 4) {
        throw new Error('Passphrase entry canceled');
      }

      if (escapeSequence !== undefined) {
        const result = consumeEscapeByte(escapeSequence, byte);

        escapeSequence = result.sequence;

        if (result.consumed) {
          continue;
        }
      }

      if (byte === 0x1b) {
        escapeSequence = 'escape';

        continue;
      }

      if (byte === 10 || byte === 13) {
        return Buffer.from(passphrase).toString('utf8');
      }

      if (byte === 8 || byte === 127) {
        let last = passphrase.pop();

        while (last !== undefined && last >= 0x80 && last <= 0xbf) {
          last = passphrase.pop();
        }

        continue;
      }

      if (byte < 0x20) {
        continue;
      }

      passphrase.push(byte);
    }
  }
}

export async function readHiddenPassphrase(
  prompt: string,
  input: HiddenPassphraseInput = process.stdin,
  output: Pick<NodeJS.WritableStream, 'write'> = process.stderr,
): Promise<string> {
  if (!input.isTTY) {
    throw new Error('A terminal is required to enter a repository key passphrase');
  }

  output.write(prompt);

  input.setRawMode(true);

  try {
    return await readRawInputLine(input);
  } finally {
    input.setRawMode(false);
    input.pause();
    output.write('\n');
  }
}

export async function getRepositoryPassphrase(
  confirm: boolean,
  options: PassphraseOptions = {},
): Promise<string> {
  const env = options.env ?? process.env.MNDW_REPO_PASSPHRASE;

  if (env !== undefined) {
    if (env.length === 0) {
      throw new Error('Repository key passphrase must not be empty');
    }

    return env;
  }

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stderr;
  const passphrase = await readHiddenPassphrase('Passphrase: ', input, output);

  if (passphrase.length === 0) {
    throw new Error('Repository key passphrase must not be empty');
  }

  if (!confirm) {
    return passphrase;
  }

  const confirmation = await readHiddenPassphrase('Confirm passphrase: ', input, output);

  if (confirmation !== passphrase) {
    throw new Error('Passphrases do not match');
  }

  return passphrase;
}
