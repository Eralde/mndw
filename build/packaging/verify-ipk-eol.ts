import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {extract} from 'tar-stream';

import {isMainModule} from '../lib/is-main-module.mjs';

interface TarMember {
  readonly name: string;
  readonly type: string;
  readonly content: Buffer;
}

interface IpkEolResult {
  readonly architectureBytes: Buffer | undefined;
  readonly issues: readonly string[];
}

function readTarMembers(contents: Buffer): Promise<TarMember[]> {
  const archive = extract();
  const members: TarMember[] = [];
  const finished = new Promise<void>((resolveFinish, reject) => {
    archive.once('finish', resolveFinish);
    archive.once('error', reject);
  });

  archive.on(
    'entry',
    (header, stream, next) => {
      const chunks: Buffer[] = [];

      stream.on(
        'data',
        (chunk: unknown) => {
          if (!Buffer.isBuffer(chunk)) {
            archive.destroy(new TypeError('tar-stream emitted a non-buffer archive entry chunk'));

            return;
          }

          chunks.push(chunk);
        },
      );
      stream.once(
        'end',
        () => {
          members.push({name: header.name, type: header.type, content: Buffer.concat(chunks)});
          next();
        },
      );
    },
  );
  archive.end(contents);

  return finished.then(() => members);
}

function normalizeTarPath(name: string): string {
  return name.replace(/^(?:\.\/)+/, '');
}

function findMember(members: readonly TarMember[], wantedName: string): TarMember | undefined {
  return members.find((member) => normalizeTarPath(member.name) === wantedName);
}

function findArchitectureBytes(control: Buffer): Buffer | undefined {
  const prefix = Buffer.from('Architecture: ');
  let start = 0;

  while (start <= control.length) {
    const newline = control.indexOf(0x0a, start);
    const end = newline === -1 ? control.length : newline;
    const line = control.subarray(start, end);

    if (line.subarray(0, prefix.length).equals(prefix)) {
      return line.subarray(prefix.length);
    }

    if (newline === -1) {
      return undefined;
    }

    start = newline + 1;
  }

  return undefined;
}

function toHex(bytes: Buffer | undefined): string {
  if (bytes === undefined) {
    return '<missing>';
  }

  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
}

export async function inspectIpkEol(ipkPath: string): Promise<IpkEolResult> {
  const ipkMembers = await readTarMembers(gunzipSync(readFileSync(ipkPath)));
  const controlTar = findMember(ipkMembers, 'control.tar.gz');
  const dataTar = findMember(ipkMembers, 'data.tar.gz');

  if (controlTar === undefined || dataTar === undefined) {
    throw new Error('IPK is missing control.tar.gz or data.tar.gz');
  }

  const controlMembers = await readTarMembers(gunzipSync(controlTar.content));
  const dataMembers = await readTarMembers(gunzipSync(dataTar.content));
  const controlFile = findMember(controlMembers, 'control');
  const issues: string[] = [];

  for (const member of controlMembers) {
    if (member.content.includes(0x0d)) {
      issues.push(`CR in control.tar entry ${member.name}`);
    }
  }

  if (controlFile === undefined) {
    issues.push('control.tar is missing ./control');
  }

  for (const member of dataMembers) {
    if (member.type === 'directory') {
      continue;
    }

    const name = normalizeTarPath(member.name);
    const isDeviceConfig = name === 'opt/etc/mndw.conf';
    const isNdmsFile = name.startsWith('opt/etc/ndm/');
    const isScript = member.content.length >= 2 && member.content[0] === 0x23 && member.content[1] === 0x21;

    if ((isDeviceConfig || isNdmsFile || isScript) && member.content.includes(0x0d)) {
      issues.push(`CR in data.tar entry ${member.name}`);
    }
  }

  return {
    architectureBytes: controlFile === undefined ? undefined : findArchitectureBytes(controlFile.content),
    issues,
  };
}

export async function main(
  args: readonly string[],
  log: (message: string) => void = console.log,
  logError: (message: string) => void = console.error,
): Promise<number> {
  if (args.length !== 1) {
    logError('Usage: node --import tsx build/packaging/verify-ipk-eol.ts <ipk>');

    return 2;
  }

  try {
    const result = await inspectIpkEol(args[0] ?? '');

    log(`Architecture value bytes (hex): ${toHex(result.architectureBytes)}`);

    if (result.issues.length === 0) {
      log('No CR found in checked IPK files.');

      return 0;
    }

    for (const issue of result.issues) {
      logError(issue);
    }

    return 1;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    logError(`Unable to inspect IPK: ${detail}`);

    return 2;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  void main(process.argv.slice(2)).then((status) => {
    process.exitCode = status;
  });
}
