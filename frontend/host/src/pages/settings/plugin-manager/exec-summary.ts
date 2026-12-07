import {EXEC_LAUNCHER_NAMES} from '@mndw/sdk';

export interface ExecSummary {
  // `exec:*` or a program that exists to run other programs.
  anyProgram: boolean;
  // Bare program names that are not launchers.
  programs: string[];
  // Files of the plugin's own `backend/`, without the leading `./`.
  ownPrograms: string[];
}

const EXEC_PREFIX = 'exec:';
const OWN_PREFIX = './';
export const isExecCapability = (capability: string): boolean => capability.startsWith(EXEC_PREFIX);

const launchers: ReadonlySet<string> = new Set(EXEC_LAUNCHER_NAMES);

/** Reads every `exec:` entry for the approval dialog; `undefined` when it declares none. */
export function summarizeExec(capabilities: readonly string[]): ExecSummary | undefined {
  const names = capabilities.filter(isExecCapability).flatMap((capability) =>
    capability.slice(EXEC_PREFIX.length).split(',')
  );

  if (names.length === 0) {
    return undefined;
  }

  const summary: ExecSummary = {anyProgram: false, programs: [], ownPrograms: []};

  for (const name of names) {
    if (name === '*' || launchers.has(name)) {
      summary.anyProgram = true;
    } else if (name.startsWith(OWN_PREFIX)) {
      summary.ownPrograms.push(name.slice(OWN_PREFIX.length));
    } else {
      summary.programs.push(name);
    }
  }

  return summary;
}

