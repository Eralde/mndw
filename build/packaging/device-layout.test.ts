import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

type Source =
  | {readonly kind: 'shell'; readonly file: string; readonly variable: string}
  | {readonly kind: 'shellPattern'; readonly file: string; readonly pattern: RegExp}
  | {readonly kind: 'goConstant'; readonly file: string; readonly name: string}
  | {readonly kind: 'goFlag'; readonly file: string; readonly flag: string}
  | {readonly kind: 'goPattern'; readonly file: string; readonly pattern: RegExp; readonly label: string};

interface DevicePathCase {
  readonly name: string;
  readonly shell: Source;
  readonly go: Source;
  readonly shellNormalize?: (value: string) => string;
  readonly goNormalize?: (value: string) => string;
}

const read = (relativePath: string): string => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

const missing = (description: string): never => {
  throw new Error(description);
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const shellAssignments = (relativePath: string): Map<string, string> => {
  const assignments = new Map<string, string>();

  for (const line of read(relativePath).split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
      ?? /^: "\$\{([A-Z][A-Z0-9_]*):=(.*)\}"$/.exec(line);
    const name = match?.[1] ?? match?.[3];
    const value = match?.[2] ?? match?.[4];

    if (name === undefined || value === undefined) {
      continue;
    }

    assignments.set(name, value);
  }

  return assignments;
};

const expandShell = (raw: string, variables: ReadonlyMap<string, string>): string => {
  let value = raw.trim().replace(/^"(.*)"$/s, '$1');

  for (let pass = 0; pass < 8; pass += 1) {
    const expanded = value
      .replace(
        /\$\{([A-Z0-9_]+)(?::-|:=)([^}]*)\}/g,
        (_match, name: string, fallback: string) => variables.get(name) ?? fallback,
      )
      .replace(/\$\{([A-Z0-9_]+)\}/g, (_match, name: string) => variables.get(name) ?? '')
      .replace(/\$([A-Z0-9_]+)/g, (_match, name: string) => variables.get(name) ?? '');

    if (expanded === value) {
      return expanded;
    }

    value = expanded;
  }

  return value;
};

const shellValue = (relativePath: string, variable: string): string => {
  const assignments = shellAssignments(relativePath);
  const raw = assignments.get(variable) ?? missing(`${relativePath}: ${variable} is missing`);
  const variables = new Map<string, string>([['MNDW_ROOT', '/opt']]);
  const root = assignments.get('MNDW_ROOT');

  if (root !== undefined) {
    variables.set('MNDW_ROOT', expandShell(root, new Map()));
  }

  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;

    for (const [name, value] of assignments) {
      if (variables.has(name)) {
        continue;
      }

      const expanded = expandShell(value, variables);

      if (!expanded.includes('$')) {
        variables.set(name, expanded);
        changed = true;
      }
    }

    if (!changed) {
      break;
    }
  }

  return expandShell(raw, variables);
};

const goConstant = (relativePath: string, name: string): string => {
  const match = new RegExp(`^\\s*(?:const\\s+)?${escapeRegExp(name)}\\s*=\\s*"([^"]*)"`, 'm').exec(
    read(relativePath),
  );

  return match?.[1] ?? missing(`${relativePath}: ${name} constant is missing`);
};

const goFlag = (relativePath: string, flag: string): string => {
  const match = new RegExp(`StringVar\\(&cfg\\.\\w+,\\s*"${escapeRegExp(flag)}",\\s*"([^"]*)"`).exec(
    read(relativePath),
  );

  return match?.[1] ?? missing(`${relativePath}: --${flag} default is missing`);
};

const patternValue = (relativePath: string, pattern: RegExp, label: string): string => {
  const match = pattern.exec(read(relativePath));

  return match?.[1] ?? missing(`${relativePath}: ${label} is missing`);
};

const shellPatternValue = (relativePath: string, pattern: RegExp): string => {
  const raw = patternValue(relativePath, pattern, 'shell pattern');
  const root = shellValue(relativePath, 'MNDW_ROOT');

  return expandShell(raw, new Map([['MNDW_ROOT', root]]));
};

const valueOf = (source: Source): string => {
  switch (source.kind) {
    case 'shell':
      return shellValue(source.file, source.variable);
    case 'shellPattern':
      return shellPatternValue(source.file, source.pattern);
    case 'goConstant':
      return goConstant(source.file, source.name);
    case 'goFlag':
      return goFlag(source.file, source.flag);
    case 'goPattern':
      return patternValue(source.file, source.pattern, source.label);
  }
};

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

const shell = (file: string, variable: string): Source => {
  return {kind: 'shell', file, variable};
};
const shellPattern = (file: string, pattern: RegExp): Source => {
  return {kind: 'shellPattern', file, pattern};
};
const goConst = (file: string, name: string): Source => {
  return {kind: 'goConstant', file, name};
};
const goFlagDefault = (file: string, flag: string): Source => {
  return {kind: 'goFlag', file, flag};
};
const go = (file: string, pattern: RegExp, label: string): Source => {
  return {kind: 'goPattern', file, pattern, label};
};

const initScript = 'build/packaging/init/S70mndwd';
const cleanupScript = 'build/packaging/files/opt/bin/mndw-cleanup';
const selfUpdateHelper = 'build/packaging/files/opt/share/www/mndw/bin/mndw-self-update.sh';
const preinst = 'build/packaging/ipk/preinst';
const postinst = 'build/packaging/ipk/postinst';
const postrm = 'build/packaging/ipk/postrm';
const daemonConfig = 'daemon/mndwd/cmd/mndwd/config.go';
const initdService = 'daemon/mndwd/internal/initd/service.go';
const initdProc = 'daemon/mndwd/internal/initd/proc.go';
const opkgManager = 'daemon/mndwd/internal/opkg/opkg.go';
const opkgRunner = 'daemon/mndwd/internal/opkg/run.go';
const selfUpdateRunner = 'daemon/mndwd/internal/selfupdate/runner.go';
const backendRuntime = 'daemon/mndwd/internal/backend/runtime.go';
const eventLifecycle = 'daemon/mndwd/cmd/mndwd/event_lifecycle.go';
const eventsStorage = 'daemon/mndwd/internal/events/storage.go';
const telemetryCapability = 'daemon/mndwd/internal/telemetry/ring_capability.go';

const cases: readonly DevicePathCase[] = [
  {
    name: 'data directory',
    shell: shell(initScript, 'DATA_DIR'),
    go: goFlagDefault(daemonConfig, 'data-dir'),
  },
  {
    name: 'data directory in cleanup',
    shell: shell(cleanupScript, 'DATA_DIR'),
    go: goFlagDefault(daemonConfig, 'data-dir'),
  },
  {
    name: 'data directory in preinst',
    shell: shell(preinst, 'DATA_DIR'),
    go: goFlagDefault(daemonConfig, 'data-dir'),
  },
  {
    name: 'data directory in postinst',
    shell: shell(postinst, 'DATA_DIR'),
    go: goFlagDefault(daemonConfig, 'data-dir'),
  },
  {
    name: 'data directory in postrm',
    shell: shell(postrm, 'DATA_DIR'),
    go: goFlagDefault(daemonConfig, 'data-dir'),
  },
  {
    name: 'builtin plugins directory',
    shell: shellPattern(initScript, /--builtin-plugins-dir\s+"([^"]+)"/),
    go: goFlagDefault(daemonConfig, 'builtin-plugins-dir'),
  },
  {
    name: 'secrets directory',
    shell: shell(initScript, 'KEY_DIR'),
    go: goConst(daemonConfig, 'defaultRCISessionKeyDir'),
  },
  {
    name: 'secrets directory in cleanup',
    shell: shell(cleanupScript, 'MNDW_SECRETS_DIR'),
    go: goConst(daemonConfig, 'defaultRCISessionKeyDir'),
  },
  {
    name: 'plugin runtime root',
    shell: shell(initScript, 'PLUGIN_RUNTIME_DIR'),
    go: goConst(daemonConfig, 'defaultPluginRuntimeRoot'),
  },
  {
    name: 'plugin runtime root fallback',
    shell: shell(initScript, 'PLUGIN_RUNTIME_DIR'),
    go: go(backendRuntime, /config\.RuntimeRoot\s*=\s*"([^"]*)"/, 'RuntimeRoot default'),
  },
  {
    name: 'crash log',
    shell: shell(initScript, 'CRASH_LOG_FILE'),
    go: goConst(daemonConfig, 'defaultDiagnosticsCrashLogFile'),
  },
  {
    name: 'crash log in cleanup',
    shell: shell(cleanupScript, 'MNDW_CRASH_LOG_FILE'),
    go: goConst(daemonConfig, 'defaultDiagnosticsCrashLogFile'),
  },
  {
    name: 'telemetry rrd directory',
    shell: shell(postinst, 'RRD_DIR'),
    go: goConst(daemonConfig, 'defaultRRDDir'),
  },
  {
    name: 'telemetry rrd fallback',
    shell: shell(postinst, 'RRD_DIR'),
    go: go(telemetryCapability, /config\.RRDDir\s*=\s*"([^"]*)"/, 'RRDDir default'),
  },
  {
    name: 'diagnostics log',
    shell: shellPattern(initScript, /--log-file\s+(\S+)/),
    go: goConst(daemonConfig, 'defaultDiagnosticsLogFile'),
  },
  {
    name: 'pid file',
    shell: shell(initScript, 'PID_FILE'),
    go: goConst(initdService, 'defaultMndwdPidfile'),
  },
  {
    name: 'pid file in cleanup',
    shell: shell(cleanupScript, 'MNDW_PID_FILE'),
    go: goConst(initdService, 'defaultMndwdPidfile'),
  },
  {
    name: 'init directory',
    shell: shell(cleanupScript, 'MNDW_MNDWD_INIT'),
    go: goConst(initdService, 'defaultInitDir'),
    shellNormalize: (value) => path.posix.dirname(value),
  },
  {
    name: 'opkg lists directory',
    shell: shell(cleanupScript, 'MNDW_OPKG_LISTS_DIR'),
    go: go(opkgManager, /listsDir:\s*"([^"]*)"/, 'listsDir'),
    goNormalize: trimTrailingSlash,
  },
  {
    name: 'opkg lists fallback',
    shell: shell(cleanupScript, 'MNDW_OPKG_LISTS_DIR'),
    go: go(opkgRunner, /m\.listsDir\s*=\s*"([^"]*)"/, 'listsDir default'),
    goNormalize: trimTrailingSlash,
  },
  {
    name: 'self-update state in cleanup',
    shell: shell(cleanupScript, 'MNDW_CACHE_DIR'),
    go: goConst(daemonConfig, 'defaultSelfUpdateStateDir'),
  },
  {
    name: 'self-update state in helper',
    shell: shell(selfUpdateHelper, 'STATE_DIR'),
    go: goConst(daemonConfig, 'defaultSelfUpdateStateDir'),
  },
  {
    name: 'self-update state in postinst',
    shell: shell(postinst, 'MNDW_STATE_DIR'),
    go: goConst(daemonConfig, 'defaultSelfUpdateStateDir'),
  },
  {
    name: 'self-update helper',
    shell: shellPattern(initScript, /--frontend-dir\s+"([^"]+)"/),
    go: goConst(daemonConfig, 'defaultSelfUpdateHelper'),
    shellNormalize: (value) => path.posix.join(value, 'bin', 'mndw-self-update.sh'),
  },
  {
    name: 'self-update helper fallback in runner',
    shell: shellPattern(initScript, /--frontend-dir\s+"([^"]+)"/),
    go: go(selfUpdateRunner, /config\.PackagedHelper\s*=\s*"([^"]*)"/, 'PackagedHelper default'),
    shellNormalize: (value) => path.posix.join(value, 'bin', 'mndw-self-update.sh'),
  },
  {
    name: 'self-update state fallback in runner',
    shell: shell(selfUpdateHelper, 'STATE_DIR'),
    go: go(selfUpdateRunner, /config\.StateDir\s*=\s*"([^"]*)"/, 'StateDir default'),
  },
  {
    name: 'self-update state fallback in opkg',
    shell: shell(selfUpdateHelper, 'STATE_DIR'),
    go: go(opkgRunner, /m\.stateDir\s*=\s*"([^"]*)"/, 'stateDir default'),
  },
  {
    name: 'storage monitor root',
    shell: shell(initScript, 'MNDW_ROOT'),
    go: go(eventLifecycle, /NewStorageMonitor\("([^"]*)"/, 'storage monitor path'),
  },
  {
    name: 'storage monitor root fallback',
    shell: shell(initScript, 'MNDW_ROOT'),
    go: go(eventsStorage, /path\s*=\s*"([^"]*)"/, 'storage monitor default'),
  },
  {
    name: 'entware root',
    shell: shell(initScript, 'MNDW_ROOT'),
    go: goConst(initdProc, 'entwareRoot'),
  },
];

const rootScripts = [
  initScript,
  cleanupScript,
  'build/packaging/files/opt/share/www/mndw/bin/mndw-device-port.sh',
  'build/packaging/hooks/ndm/mndw-hook-common.sh',
  'build/packaging/ipk/preinst',
  'build/packaging/ipk/postinst',
  'build/packaging/ipk/prerm',
  'build/packaging/ipk/postrm',
];

describe('device layout', () => {
  it.each(rootScripts)('%s uses the Go installation root', (script) => {
    expect(shellValue(script, 'MNDW_ROOT')).toBe(goConstant(initdProc, 'entwareRoot'));
  });

  it.each(cases)('$name is the same in the shell script and the Go default', (entry) => {
    const shellPath = entry.shellNormalize?.(valueOf(entry.shell)) ?? valueOf(entry.shell);
    const goPath = entry.goNormalize?.(valueOf(entry.go)) ?? valueOf(entry.go);

    expect(shellPath).toBe(goPath);
  });
});
