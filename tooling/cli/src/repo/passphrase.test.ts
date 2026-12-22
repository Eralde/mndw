import {describe, expect, test} from 'vitest';

import {type HiddenPassphraseInput, getRepositoryPassphrase, readHiddenPassphrase} from './passphrase.js';

class FakeInput implements HiddenPassphraseInput {
  public readonly isTTY: boolean;
  public readonly rawModes: boolean[] = [];
  private readonly chunks: Buffer[];
  private listener: ((chunk: Buffer | string) => void) | undefined;

  constructor(lines: readonly string[], isTTY = true) {
    this.isTTY = isTTY;
    this.chunks = lines.map((line) => Buffer.from(`${line}\r`));
  }

  public once(_event: 'data', listener: (chunk: Buffer | string) => void): this {
    this.listener = listener;

    return this;
  }

  public pause(): this {
    return this;
  }

  public resume(): this {
    const chunk = this.chunks.shift();

    if (chunk !== undefined) {
      const listener = this.listener;

      this.listener = undefined;

      listener?.(chunk);
    }

    return this;
  }

  public setRawMode(mode: boolean): this {
    this.rawModes.push(mode);

    return this;
  }
}

function outputSink(): {readonly output: () => string; readonly stream: Pick<NodeJS.WritableStream, 'write'>} {
  let text = '';

  return {
    output: () => text,
    stream: {
      write: (chunk: string | Uint8Array): boolean => {
        text += String(chunk);

        return true;
      },
    },
  };
}

describe('repository key passphrase input', () => {
  test('uses the automation environment variable without printing it', async () => {
    const output = outputSink();

    await expect(getRepositoryPassphrase(true, {env: 'script-passphrase', output: output.stream}))
      .resolves.toBe('script-passphrase');
    expect(output.output()).toBe('');
  });

  test('reads hidden terminal input and restores normal mode', async () => {
    const input = new FakeInput(['terminal-passphrase']);
    const output = outputSink();

    await expect(readHiddenPassphrase('Passphrase: ', input, output.stream)).resolves.toBe('terminal-passphrase');
    expect(input.rawModes).toEqual([true, false]);
    expect(output.output()).toBe('Passphrase: \n');
    expect(output.output()).not.toContain('terminal-passphrase');
  });

  test('keeps UTF-8 passphrases and erases one character on backspace', async () => {
    const input = new FakeInput(['парольь\x7f']);
    const output = outputSink();

    await expect(readHiddenPassphrase('Passphrase: ', input, output.stream)).resolves.toBe('пароль');
    expect(output.output()).not.toContain('пароль');
  });

  test.each(['\x03', '\x04'])('cancels hidden input on Ctrl+C or Ctrl+D', async (cancelByte) => {
    const input = new FakeInput([`partial${cancelByte}`]);

    await expect(readHiddenPassphrase('Passphrase: ', input)).rejects.toMatchObject({
      message: 'Passphrase entry canceled',
    });
    expect(input.rawModes).toEqual([true, false]);
  });

  test('ignores other control bytes and terminal escape sequences', async () => {
    const input = new FakeInput(['ab\x01cd\x1b[31mEF\x1bOA\x1b]0;title\x07gh']);

    await expect(readHiddenPassphrase('Passphrase: ', input)).resolves.toBe('abcdEFgh');
  });

  test('drops a lone ESC without swallowing the next passphrase character', async () => {
    const input = new FakeInput(['ab\x1bcd']);

    await expect(readHiddenPassphrase('Passphrase: ', input)).resolves.toBe('abcd');
  });

  test('confirms terminal input and rejects a mismatch without echoing either value', async () => {
    const input = new FakeInput(['first-passphrase', 'second-passphrase']);
    const output = outputSink();

    await expect(getRepositoryPassphrase(true, {input, output: output.stream}))
      .rejects.toThrow('Passphrases do not match');
    expect(input.rawModes).toEqual([true, false, true, false]);
    expect(output.output()).not.toContain('first-passphrase');
    expect(output.output()).not.toContain('second-passphrase');
  });

  test('requires a terminal when no environment passphrase is supplied', async () => {
    const input = new FakeInput([], false);

    await expect(readHiddenPassphrase('Passphrase: ', input)).rejects.toThrow('A terminal is required');
  });
});
