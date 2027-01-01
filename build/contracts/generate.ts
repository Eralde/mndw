import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {dirname, join, relative, resolve} from 'node:path';

import {
  BACKEND_ACCESSES,
  BACKEND_RUNTIMES,
  BACKEND_TRANSPORTS,
  DEVICE_CONDITION_CAPABILITIES,
  EVENT_CAPABILITY_PATTERN,
  EXEC_CAPABILITY_PATTERN,
  EXEC_LAUNCHER_NAMES,
  PERSISTENT_RCI_CAPABILITIES,
  createEventSchemaDocument,
  createManifestSchemaDocument,
  createMwsMemberSchemaDocument,
  createRepositoryIndexSchemaDocument,
} from '@mndw/sdk-internal';
import {
  CONTENT_SECURITY_POLICY_ENFORCE,
  CONTENT_SECURITY_POLICY_ENFORCE_WITHOUT_FRAME_ANCESTORS,
  CONTENT_SECURITY_POLICY_FRAME_ANCESTORS,
  CONTENT_SECURITY_POLICY_REPORT_ONLY,
} from '@mndw/sdk-internal/content-security-policy';
import {
  ALL_THEME_CSS_VARIABLES,
  BASE_PALETTE_CSS_VARIABLES,
  PALETTE_CONTRAST_PAIRS,
  buildPalette,
  deriveRaisedButtonTokens,
} from '../../tooling/palette-core/src/index.js';
import {renderCss, renderTs} from '../../build/palette/scripts/gen-tokens.js';
import {SCALE} from '../../build/palette/src/scale.js';
import {isMainModule} from '../lib/is-main-module.mjs';
import {generateSharedDependencyContracts} from './generate-shared-deps.js';

export interface GenerateContractsOptions {
  readonly repoRoot: string;
  readonly outputRoot?: string;
}

interface FixtureMapping {
  readonly source: string;
  readonly destinations: readonly string[];
  readonly include?: (relativePath: string) => boolean;
}

interface DaemonErrorCodeEntry {
  readonly code: string;
  readonly description: string;
  readonly userFacing: boolean;
}

interface DaemonErrorCodeContract {
  readonly schemaVersion: 1;
  readonly errorCodes: readonly DaemonErrorCodeEntry[];
}

function isRepositoryDraftFile(relativePath: string): boolean {
  return relativePath.split(/[\\/]/)[0] === 'draft';
}

const fixtureMappings: readonly FixtureMapping[] = [
  {
    source: 'contracts/manifest/fixtures',
    destinations: [
      'frontend/sdk/fixtures/manifests',
      'daemon/contracts-go/fixtures/manifests',
    ],
  },
  {
    source: 'contracts/palette/fixtures',
    destinations: ['frontend/sdk/fixtures/palettes', 'daemon/mndwd/internal/palette/fixtures/palettes'],
  },
  {
    source: 'contracts/i18n-packages',
    destinations: ['tooling/cli/fixtures/i18n-packages', 'daemon/mndwd/internal/mgmt/fixtures/i18n-packages'],
  },
  {
    source: 'contracts/protocol',
    destinations: ['daemon/contracts-go/fixtures/protocol'],
    include: (relativePath) => relativePath.endsWith('.golden.json'),
  },
  {
    source: 'contracts/mws-member/fixtures',
    destinations: ['frontend/sdk/fixtures/mws-members', 'daemon/mndwd/internal/mwsmembers/fixtures'],
  },
  {
    source: 'contracts/rci-session/fixtures/capability',
    destinations: [
      'frontend/host/src/services/fixtures/rci-session/capability',
      'daemon/mndwd/internal/rcisession/testdata/capability',
    ],
  },
  {
    source: 'contracts/events/fixtures',
    destinations: [
      'frontend/sdk/fixtures/events',
      'daemon/contracts-go/fixtures/events',
      'daemon/mndwd/internal/events/fixtures',
    ],
  },
  {
    source: 'contracts/hooks',
    destinations: ['daemon/mndwd/internal/events/hookfixtures'],
  },
  {
    source: 'contracts/mgmt/fixtures',
    destinations: ['daemon/mndwd/internal/mgmt/fixtures/mgmt', 'frontend/host/src/runtime/fixtures/mgmt'],
  },
  {
    source: 'contracts/history/fixtures',
    destinations: ['daemon/mndwd/internal/telemetry/history/api/fixtures', 'frontend/sdk/fixtures/history'],
  },
  {
    source: 'contracts/redact/fixtures',
    destinations: ['daemon/mndwd/internal/redact/fixtures', 'frontend/host/src/services/fixtures/redact'],
  },
  {
    source: 'contracts/repository/fixtures',
    destinations: [
      'tooling/cli/fixtures/repository',
      'daemon/mndwd/internal/pluginrepo/testdata/repository',
      'daemon/contracts-go/repository/testdata/repository',
    ],
    include: (relativePath) => !isRepositoryDraftFile(relativePath),
  },
  // The authors' service contract: only the CLI reads it, and the Go module embeds it for tests of importers. The
  // daemon has no use for it. This mapping must stay after the one above, which clears the CLI's repository folder.
  {
    source: 'contracts/repository/fixtures/draft',
    destinations: [
      'tooling/cli/fixtures/repository/draft',
      'daemon/contracts-go/repository/drafttest/corpus',
    ],
  },
  {
    source: 'contracts/clients/fixtures',
    destinations: [
      'daemon/mndwd/internal/clientlinks/fixtures',
      'frontend/host/src/services/domain/clients/fixtures/links',
    ],
  },
  {
    source: 'contracts/csp',
    destinations: [
      'daemon/mndwd/internal/frontend/testdata/csp',
    ],
  },
];

const manifestSchemaPaths = [
  'contracts/manifest/manifest.schema.json',
  'frontend/sdk/manifest.schema.json',
] as const;

const repositoryIndexSchemaPath = 'contracts/repository/index.schema.json';

const mwsMemberSchemaPath = 'contracts/mws-member/mws-member.schema.json';
const rciSessionStatusCategoriesPath = 'contracts/rci-session/status-categories.json';
const hostRciSessionStatusCategoriesPath = 'frontend/host/src/services/rci-session-status-categories.ts';

const tokenContractPath = 'contracts/tokens.json';
const generatedGoThemeTokensPath = 'daemon/mndwd/internal/palette/theme_tokens_generated.go';
const eventSchemaPath = 'contracts/events/events.schema.json';
const generatedGoEventsPath = 'daemon/contracts-go/events/events.go';
const generatedGoCapabilitiesPath = 'daemon/contracts-go/manifest/capabilities_generated.go';
const generatedGoBackendValuesPath = 'daemon/contracts-go/manifest/backend_values_generated.go';
const generatedGoBuiltinPluginNamesPath = 'daemon/contracts-go/repository/builtin_names_generated.go';
const generatedGoContentSecurityPolicyPath = 'daemon/mndwd/internal/httpx/content_security_policy_generated.go';
const legacyGeneratedGoCapabilitiesPath = 'daemon/contracts-go/manifest/permissions_generated.go';
const daemonErrorCodeSourcePath = 'daemon/mndwd/internal/httpx/error.go';
const daemonErrorCodeContractPath = 'contracts/protocol/error-codes.json';
const generatedSdkErrorCodesPath = 'frontend/sdk/src/daemon-error-code.generated.ts';
const generatedHostErrorCodesPath = 'frontend/host/src/services/daemon-error-code.generated.ts';
const daemonErrorCodesNotUserFacing = new Set([
  'TOO_MANY_REQUESTS',
  'HISTORY_DISABLED',
  'HISTORY_UNAVAILABLE',
  'HISTORY_FULL',
  // The host never shows it: the SDK maps it to `TOO_LARGE` for the plugin that asked.
  'HISTORY_RANGE_TOO_LARGE',
]);
const backendWebSocketCloseCodesPath = 'contracts/protocol/backend-websocket-close-codes.json';
const hostServicesPath = 'contracts/hostproto/host-services.json';
const cliHostServicesPath = 'tooling/cli/src/host-services.generated.json';
const nimBackendServicesPath = 'packages/nim-mndw-backend/services.json';
const cliNimBackendServicesPath = 'tooling/cli/src/nim-sdk-services.generated.json';
const backendWebSocketCloseCodeDestinations = [
  'daemon/contracts-go/fixtures/protocol/backend-websocket-close-codes.json',
  'frontend/sdk/fixtures/protocol/backend-websocket-close-codes.json',
] as const;

const mwsMacAddressCaseDestinations = [
  'daemon/mndwd/internal/mwsmembers/testdata/mac-addresses.json',
  'plugins/builtin/mws-page/backend/internal/persistent/testdata/mac-addresses.json',
  'plugins/builtin/mws-page/src/fixtures/mac-addresses.json',
  'frontend/host/src/services/domain/mws/fixtures/contract/mac-addresses.json',
] as const;
const clientLinkCaseDestinations = [
  'daemon/mndwd/internal/clientlinks/testdata/link-cases.json',
  'frontend/host/src/services/domain/clients/fixtures/contract/link-cases.json',
] as const;

function listFiles(root: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(root).sort()) {
    if (entry === '.nocommit') {
      continue;
    }

    const absolutePath = join(root, entry);

    if (statSync(absolutePath).isDirectory()) {
      for (const file of listFiles(absolutePath)) {
        files.push(join(entry, file));
      }
    } else {
      files.push(entry);
    }
  }

  return files;
}

function parseDaemonErrorCodeConstants(source: string): Array<{name: string; code: string; description: string}> {
  const entries: Array<{name: string; code: string; description: string}> = [];
  const comments: string[] = [];
  let inBlock = false;

  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!inBlock) {
      inBlock = trimmed === 'const (';
      continue;
    }

    if (trimmed === ')') {
      break;
    }

    if (trimmed === '') {
      comments.length = 0;
      continue;
    }

    if (trimmed.startsWith('//')) {
      comments.push(trimmed.slice(2).trim());
      continue;
    }

    const match = trimmed.match(/^(Code[A-Za-z0-9_]+)\s*=\s*"([A-Za-z][A-Za-z0-9_]*)"$/);

    if (match === null) {
      if (/^Code[A-Za-z0-9_]+\s*=/.test(trimmed)) {
        throw new Error(`Unsupported daemon error-code declaration: ${trimmed}`);
      }

      comments.length = 0;
      continue;
    }

    if (comments.length === 0) {
      throw new Error(`${match[1]} must have a Go comment describing its error code`);
    }

    entries.push({
      name: match[1],
      code: match[2],
      description: comments.join(' ').replace(new RegExp(`^${match[1]}\\s+`), ''),
    });

    comments.length = 0;
  }

  if (!inBlock || entries.length === 0) {
    throw new Error('Daemon error-code source must contain a non-empty const block');
  }

  const names = new Set<string>();
  const codes = new Set<string>();

  for (const entry of entries) {
    if (names.has(entry.name) || codes.has(entry.code)) {
      throw new Error(`Duplicate daemon error code: ${entry.name}=${entry.code}`);
    }

    names.add(entry.name);
    codes.add(entry.code);
  }

  return entries;
}

function renderErrorCodeType(name: string, codes: readonly string[]): string {
  return `export type ${name} =\n${codes.map((code) => `  | '${code}'`).join('\n')};`;
}

function renderSdkDaemonErrorCodes(contract: DaemonErrorCodeContract): string {
  const codes = contract.errorCodes.map((entry) => entry.code);

  return [
    '// Generated from contracts/protocol/error-codes.json. Do not edit by hand.',
    renderErrorCodeType('DaemonErrorCode', codes),
  ].join('\n\n') + '\n';
}

function renderHostDaemonErrorCodes(contract: DaemonErrorCodeContract): string {
  const codes = contract.errorCodes.map((entry) => entry.code);
  const userFacingCodes = contract.errorCodes.filter((entry) => entry.userFacing).map((entry) => entry.code);
  const values = `export const USER_FACING_DAEMON_ERROR_CODES = [\n${
    userFacingCodes.map((code) => `  '${code}',`).join('\n')
  }\n] as const;`;

  return [
    '// Generated from contracts/protocol/error-codes.json. Do not edit by hand.',
    renderErrorCodeType('DaemonErrorCode', codes),
    values,
    renderErrorCodeType('UserFacingDaemonErrorCode', userFacingCodes),
  ].join('\n\n') + '\n';
}

function generateDaemonErrorCodeContracts(options: GenerateContractsOptions): void {
  const repoRoot = resolve(options.repoRoot);
  const outputRoot = resolve(options.outputRoot ?? repoRoot);
  const sourcePath = join(repoRoot, daemonErrorCodeSourcePath);
  const source = readFileSync(sourcePath, 'utf8');
  const constants = parseDaemonErrorCodeConstants(source);
  const daemonRoot = join(repoRoot, 'daemon/mndwd');
  const daemonSources = listFiles(daemonRoot)
    .filter((file) => file.endsWith('.go') && !file.endsWith('_test.go') && file !== 'internal/httpx/error.go')
    .map((file) => readFileSync(join(daemonRoot, file), 'utf8'));
  const contract: DaemonErrorCodeContract = {
    schemaVersion: 1,
    errorCodes: constants.map((entry) => {
      const codeNamePattern = new RegExp(`\\b${entry.name}\\b`);

      return {
        code: entry.code,
        description: entry.description,
        userFacing: !daemonErrorCodesNotUserFacing.has(entry.code)
          && daemonSources.some((daemonSource) => codeNamePattern.test(daemonSource)),
      };
    }),
  };
  const contractPath = join(outputRoot, daemonErrorCodeContractPath);
  const sdkOutputPath = join(outputRoot, generatedSdkErrorCodesPath);
  const hostOutputPath = join(outputRoot, generatedHostErrorCodesPath);

  mkdirSync(dirname(contractPath), {recursive: true});
  mkdirSync(dirname(sdkOutputPath), {recursive: true});
  mkdirSync(dirname(hostOutputPath), {recursive: true});
  writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`);

  const generatedContract = JSON.parse(readFileSync(contractPath, 'utf8')) as DaemonErrorCodeContract;

  writeFileSync(sdkOutputPath, renderSdkDaemonErrorCodes(generatedContract));
  writeFileSync(hostOutputPath, renderHostDaemonErrorCodes(generatedContract));
}

function copyDirectory(
  sourceRoot: string,
  destinationRoot: string,
  include: (relativePath: string) => boolean = () => true,
): void {
  const files = listFiles(sourceRoot).filter(include);

  if (files.length === 0) {
    throw new Error(`Contract source directory is empty: ${sourceRoot}`);
  }

  rmSync(destinationRoot, {force: true, recursive: true});

  for (const relativePath of files) {
    const sourcePath = join(sourceRoot, relativePath);
    const destinationPath = join(destinationRoot, relativePath);

    mkdirSync(dirname(destinationPath), {recursive: true});
    copyFileSync(sourcePath, destinationPath);
  }
}

export function generateManifestSchema(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const document = createManifestSchemaDocument();
  const contents = `${JSON.stringify(document, null, 2)}\n`;

  for (const relativePath of manifestSchemaPaths) {
    const outputPath = join(outputRoot, relativePath);

    mkdirSync(dirname(outputPath), {recursive: true});
    writeFileSync(outputPath, contents);
  }
}

export function generateRepositoryIndexSchema(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const outputPath = join(outputRoot, repositoryIndexSchemaPath);
  const document = createRepositoryIndexSchemaDocument();

  mkdirSync(dirname(outputPath), {recursive: true});
  writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`);
}

type JsonSchema = Record<string, unknown>;

const asJsonSchema = (value: unknown, label: string): JsonSchema => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }

  return value as JsonSchema;
};

const asString = (value: unknown, label: string): string => {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`);
  }

  return value;
};

const asStringArray = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`${label} must be a string array`);
  }

  return value;
};

const asSchemaArray = (value: unknown, label: string): JsonSchema[] => {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }

  return value.map((item, index) => asJsonSchema(item, `${label}[${index}]`));
};

const schemaLiterals = (schema: JsonSchema, label: string): string[] => {
  if (typeof schema.const === 'string') {
    return [schema.const];
  }

  if (Array.isArray(schema.enum) && schema.enum.every((value) => typeof value === 'string')) {
    return schema.enum;
  }

  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.flatMap((value, index) =>
      schemaLiterals(
        asJsonSchema(value, `${label}.anyOf[${index}]`),
        `${label}.anyOf[${index}]`,
      )
    );
  }

  throw new Error(`${label} must contain string literals`);
};

const initialisms: Readonly<Record<string, string>> = {
  id: 'ID',
  ip: 'IP',
  mac: 'MAC',
  mws: 'MWS',
  rci: 'RCI',
  ssid: 'SSID',
  usb: 'USB',
};

const goFieldName = (name: string): string => {
  return name.split('_').map((part) => {
    return initialisms[part] ?? `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`;
  })
    .join('');
};

export const goType = (schema: JsonSchema, path: string): string => {
  if (schema.enum !== undefined) {
    if (Array.isArray(schema.enum) && schema.enum.every((value) => typeof value === 'string')) {
      return 'string';
    }

    throw new Error(`unsupported JSON schema construct at ${path}`);
  }

  if (schema.anyOf !== undefined || Array.isArray(schema.type)) {
    throw new Error(`unsupported JSON schema construct at ${path}`);
  }

  const schemaType = schema.type;

  if (schemaType === 'string') {
    return 'string';
  }

  if (schemaType === 'integer' || schemaType === 'number') {
    return 'int64';
  }

  if (schemaType === 'boolean') {
    return 'bool';
  }

  if (schemaType === 'array') {
    const itemsPath = `${path}.items`;

    return `[]${goType(asJsonSchema(schema.items, itemsPath), itemsPath)}`;
  }

  if (schemaType === 'object') {
    const additionalProperties = schema.additionalProperties;

    if (typeof additionalProperties === 'object' && additionalProperties !== null) {
      const additionalPropertiesPath = `${path}.additionalProperties`;

      return `map[string]${
        goType(asJsonSchema(additionalProperties, additionalPropertiesPath), additionalPropertiesPath)
      }`;
    }

    return 'json.RawMessage';
  }

  throw new Error(`unsupported JSON schema construct at ${path}`);
};

const topicTypeName = (topic: string): string => {
  return topic.split('.').map(goFieldName)
    .join('');
};

function renderGoEvents(document: JsonSchema): string {
  const branches = asSchemaArray(document.anyOf, 'event schema anyOf');
  const rows = branches.map((branch, index) => {
    const properties = asJsonSchema(branch.properties, `event branch ${index} properties`);
    const topicSchema = asJsonSchema(properties.topic, `event branch ${index} topic`);
    const sourceSchema = asJsonSchema(properties.source, `event branch ${index} source`);
    const payloadSchema = asJsonSchema(properties.payload, `event branch ${index} payload`);
    const payloadProperties = asJsonSchema(payloadSchema.properties, `event branch ${index} payload properties`);
    const topic = asString(topicSchema.const, `event branch ${index} topic`);

    return {
      topic,
      sources: schemaLiterals(sourceSchema, `event branch ${index} source`),
      payloadName: `${topicTypeName(topic)}Payload`,
      payloadProperties,
      required: new Set(asStringArray(payloadSchema.required ?? [], `event branch ${index} payload required`)),
    };
  });

  const payloadStructs = rows.map((row) => {
    const fields = Object.entries(row.payloadProperties).map(([name, rawSchema]) => {
      const schema = asJsonSchema(rawSchema, `payload field ${row.topic}.${name}`);
      const path = `payload field ${row.topic}.${name}`;
      const optional = !row.required.has(name);
      const fieldType = goType(schema, path);
      const isMap = schema.type === 'object' && typeof schema.additionalProperties === 'object'
        && schema.additionalProperties !== null;
      const type = optional && !isMap ? `*${fieldType}` : fieldType;
      const jsonTag = optional ? `${name},omitempty` : name;

      return `\t${goFieldName(name).padEnd(20)} ${type.padEnd(18)} \`json:"${jsonTag}"\``;
    });

    return `type ${row.payloadName} struct {\n${fields.join('\n')}\n}`;
  }).join('\n\n');

  const sourceConstants = ['hook', 'log', 'internal']
    .map((source) => `\tSource${goFieldName(source)} Source = "${source}"`)
    .join('\n');
  const topicConstants = rows
    .map((row) => `\tTopic${row.payloadName.slice(0, -'Payload'.length)} Topic = "${row.topic}"`)
    .join('\n');

  return `// GENERATED from frontend/sdk/src/event-schema.ts — do not edit by hand.
package events

import "encoding/json"

type Source string

const (
${sourceConstants}
)

type Topic string

const (
${topicConstants}
)

type Event struct {
\tID      string          \`json:"id"\`
\tTs      int64           \`json:"ts"\`
\tTopic   Topic           \`json:"topic"\`
\tSource  Source          \`json:"source"\`
\tPayload json.RawMessage \`json:"payload"\`
}

${payloadStructs}
`;
}

function generateEventContracts(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const document = createEventSchemaDocument();
  const schemaPath = join(outputRoot, eventSchemaPath);
  const goPath = join(outputRoot, generatedGoEventsPath);

  mkdirSync(dirname(schemaPath), {recursive: true});
  mkdirSync(dirname(goPath), {recursive: true});
  writeFileSync(schemaPath, `${JSON.stringify(document, null, 2)}\n`);
  writeFileSync(goPath, renderGoEvents(document));
  execFileSync('gofmt', ['-w', goPath], {stdio: 'pipe'});
}

const goCapabilityConstName = (capability: string): string => {
  return `${goFieldName(capability.replace(/[-:]/g, '_'))}Capability`;
};

const goLauncherConstName = (name: string): string => {
  const suffix = name.split(/[^A-Za-z0-9]+/)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join('');

  return `ExecLauncher${suffix}`;
};

function renderGoCapabilities(): string {
  const eventPattern = EVENT_CAPABILITY_PATTERN.source;
  const execPattern = EXEC_CAPABILITY_PATTERN.source;

  if (EVENT_CAPABILITY_PATTERN.flags !== '' || eventPattern.includes('`')) {
    throw new Error('EVENT_CAPABILITY_PATTERN must be flag-free and contain no backtick to render as a Go raw string.');
  }

  if (EXEC_CAPABILITY_PATTERN.flags !== '' || execPattern.includes('`')) {
    throw new Error('EXEC_CAPABILITY_PATTERN must be flag-free and contain no backtick to render as a Go raw string.');
  }

  const constants = [...PERSISTENT_RCI_CAPABILITIES, ...DEVICE_CONDITION_CAPABILITIES]
    .map((capability) => `\t${goCapabilityConstName(capability)} = "${capability}"`)
    .join('\n');
  const listItems = PERSISTENT_RCI_CAPABILITIES
    .map((capability) => `\t\t${goCapabilityConstName(capability)},`)
    .join('\n');
  const conditionListItems = DEVICE_CONDITION_CAPABILITIES
    .map((capability) => `\t\t${goCapabilityConstName(capability)},`)
    .join('\n');
  const launcherConstants = EXEC_LAUNCHER_NAMES
    .map((name) => `\t${goLauncherConstName(name)} = "${name}"`)
    .join('\n');
  const launcherListItems = EXEC_LAUNCHER_NAMES
    .map((name) => `\t\t${goLauncherConstName(name)},`)
    .join('\n');

  return `// GENERATED from frontend/sdk/src/capabilities.ts — do not edit by hand.
package manifest

const (
${constants}
)

const (
${launcherConstants}
)

// persistentRCICapabilities returns every grantable persistent RCI capability in
// authority order. It returns a fresh slice so callers cannot mutate the set.
func persistentRCICapabilities() []string {
\treturn []string{
${listItems}
\t}
}

// deviceConditionCapabilities returns every device condition a manifest may declare. A condition is never granted:
// mndwd starts the backend only while the device meets it. It returns a fresh slice.
func deviceConditionCapabilities() []string {
\treturn []string{
${conditionListItems}
\t}
}

func execLauncherNames() []string {
\treturn []string{
${launcherListItems}
\t}
}

const eventCapabilityPattern = \`${eventPattern}\`
const execCapabilityPattern = \`${execPattern}\`
`;
}

function generateGoCapabilities(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const goPath = join(outputRoot, generatedGoCapabilitiesPath);

  rmSync(join(outputRoot, legacyGeneratedGoCapabilitiesPath), {force: true});
  mkdirSync(dirname(goPath), {recursive: true});
  writeFileSync(goPath, renderGoCapabilities());
  execFileSync('gofmt', ['-w', goPath], {stdio: 'pipe'});
}

const goBackendValuePart = (part: string): string => {
  const names: Readonly<Record<string, string>> = {http: 'HTTP', websocket: 'WebSocket'};

  return names[part] ?? `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`;
};

const goBackendValueName = (category: string, value: string): string => {
  const suffix = value.split('-').map(goBackendValuePart)
    .join('');

  return `Backend${category}${suffix}`;
};

const renderGoBackendValues = (
  typeName: string,
  category: string,
  values: readonly string[],
): string => {
  const constants = values
    .map((value) => `\t${goBackendValueName(category, value)} ${typeName} = "${value}"`)
    .join('\n');

  return `type ${typeName} string

const (
${constants}
)`;
};

function renderGoBackendValueConstants(): string {
  return `// GENERATED from frontend/sdk-internal/src/manifest-schema.ts — do not edit by hand.
package manifest

${renderGoBackendValues('BackendRuntime', 'Runtime', BACKEND_RUNTIMES)}

${renderGoBackendValues('BackendTransport', 'Transport', BACKEND_TRANSPORTS)}

${renderGoBackendValues('BackendAccess', 'Access', BACKEND_ACCESSES)}
`;
}

function generateGoBackendValues(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const goPath = join(outputRoot, generatedGoBackendValuesPath);

  mkdirSync(dirname(goPath), {recursive: true});
  writeFileSync(goPath, renderGoBackendValueConstants());
  execFileSync('gofmt', ['-w', goPath], {stdio: 'pipe'});
}

export function collectBuiltinPluginNames(repoRoot: string): string[] {
  const root = join(repoRoot, 'plugins/builtin');
  const names: string[] = [];
  const pluginManifests = new Map<string, string>();

  for (const entry of readdirSync(root).sort()) {
    const entryPath = join(root, entry);
    const manifestPath = join(entryPath, 'manifest.json');

    if (!statSync(entryPath).isDirectory() || !existsSync(manifestPath)) {
      continue;
    }

    let rawManifest: unknown;

    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      throw new Error(`Invalid JSON in built-in plugin manifest ${manifestPath}: ${message}`);
    }

    if (rawManifest === null || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
      throw new Error(`Built-in plugin manifest ${manifestPath} must be a JSON object`);
    }

    const manifest = rawManifest as {name?: unknown};

    if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
      throw new Error(`Built-in plugin manifest ${manifestPath} has no name`);
    }

    const previous = pluginManifests.get(manifest.name);

    if (previous !== undefined) {
      throw new Error(
        `Built-in plugin name ${JSON.stringify(manifest.name)} is used by both ${previous} and ${manifestPath}`,
      );
    }

    pluginManifests.set(manifest.name, manifestPath);
    names.push(manifest.name);
  }

  if (names.length === 0) {
    throw new Error('No built-in plugin manifests found');
  }

  return names.sort();
}

function renderGoBuiltinPluginNames(names: readonly string[]): string {
  const items = names.map((name) => `\t\t${JSON.stringify(name)},`).join('\n');

  return `// GENERATED from plugins/builtin/*/manifest.json — do not edit by hand.

package repository

// BuiltinPluginNames returns the names of the plugins shipped with mndw.
// It returns a fresh slice so callers cannot mutate the set.
func BuiltinPluginNames() []string {
\treturn []string{
${items}
\t}
}
`;
}

function generateGoBuiltinPluginNames(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const goPath = join(outputRoot, generatedGoBuiltinPluginNamesPath);

  mkdirSync(dirname(goPath), {recursive: true});
  writeFileSync(goPath, renderGoBuiltinPluginNames(collectBuiltinPluginNames(options.repoRoot)));
  execFileSync('gofmt', ['-w', goPath], {stdio: 'pipe'});
}

function renderGoContentSecurityPolicy(): string {
  return `// GENERATED from frontend/sdk-internal/src/content-security-policy.ts — do not edit by hand.
package httpx

const (
\tcontentSecurityPolicyEnforce = ${JSON.stringify(CONTENT_SECURITY_POLICY_ENFORCE)}
\tcontentSecurityPolicyFrameAncestors = ${JSON.stringify(CONTENT_SECURITY_POLICY_FRAME_ANCESTORS)}
\tcontentSecurityPolicyEnforceWithoutFrameAncestors = ${
    JSON.stringify(CONTENT_SECURITY_POLICY_ENFORCE_WITHOUT_FRAME_ANCESTORS)
  }
\tcontentSecurityPolicyReportOnly = ${JSON.stringify(CONTENT_SECURITY_POLICY_REPORT_ONLY)}
)
`;
}

function generateGoContentSecurityPolicy(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const goPath = join(outputRoot, generatedGoContentSecurityPolicyPath);

  mkdirSync(dirname(goPath), {recursive: true});
  writeFileSync(goPath, renderGoContentSecurityPolicy());
  execFileSync('gofmt', ['-w', goPath], {stdio: 'pipe'});
}

function generateMwsMemberSchema(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const outputPath = join(outputRoot, mwsMemberSchemaPath);
  const document = createMwsMemberSchemaDocument();

  mkdirSync(dirname(outputPath), {recursive: true});
  writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`);
}

function generateRciSessionStatusCategories(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const jsonPath = join(outputRoot, rciSessionStatusCategoriesPath);
  const daemonRoot = join(options.repoRoot, 'daemon/mndwd');

  execFileSync(
    'go',
    ['run', './cmd/generate-rci-session-contract', '--output', jsonPath],
    {
      cwd: daemonRoot,
      env: {...process.env, GOCACHE: resolve(options.repoRoot, '.cache/go-build')},
      stdio: 'pipe',
    },
  );

  const categories = JSON.parse(readFileSync(jsonPath, 'utf8')) as unknown;

  if (!Array.isArray(categories) || !categories.every((value): value is string => typeof value === 'string')) {
    throw new Error('Generated RCI session status categories must be a string array.');
  }

  const hostPath = join(outputRoot, hostRciSessionStatusCategoriesPath);

  mkdirSync(dirname(hostPath), {recursive: true});

  const renderedCategories = categories.map((category) => `  '${category}',`).join('\n');

  writeFileSync(
    hostPath,
    `// GENERATED from daemon/mndwd/internal/rcisession/status — do not edit by hand.\nexport const persistentFailureCategories = [\n${renderedCategories}\n] as const;\n`,
  );
}

function goIdentifier(token: string): string {
  return token.replace(/^[a-z]/, (letter) => letter.toUpperCase());
}

function renderGoThemeTokens(): string {
  const fieldNames = BASE_PALETTE_CSS_VARIABLES.map((entry) => goIdentifier(entry.token));
  const fieldWidth = Math.max(...fieldNames.map((name) => name.length)) + 1;
  const fields = BASE_PALETTE_CSS_VARIABLES
    .map((entry, index) => {
      const optionalTag = entry.optional ? ',omitempty' : '';

      return `\t${fieldNames[index].padEnd(fieldWidth)}string \`json:"${entry.token}${optionalTag}"\``;
    })
    .join('\n');

  return `// GENERATED from tooling/palette-core/src/metadata.ts — do not edit by hand.
package palette

type ThemeTokens struct {
${fields}
}
`;
}

function generateTokenBindings(options: GenerateContractsOptions): void {
  const outputRoot = resolve(options.outputRoot ?? options.repoRoot);
  const tokenNames = ALL_THEME_CSS_VARIABLES.map((entry) => entry.token);
  const knownTokens = new Set(tokenNames);

  if (knownTokens.size !== tokenNames.length) {
    throw new Error('Palette metadata contains duplicate token names.');
  }

  for (const pair of PALETTE_CONTRAST_PAIRS) {
    if (!knownTokens.has(pair.fg) || !knownTokens.has(pair.bg)) {
      throw new Error(`Palette contrast pair references unknown token: ${pair.fg} on ${pair.bg}`);
    }
  }

  const defaults = {dark: buildPalette('dark'), light: buildPalette('light')};
  const derivedDefaults = {
    dark: deriveRaisedButtonTokens(defaults.dark, 'dark'),
    light: deriveRaisedButtonTokens(defaults.light, 'light'),
  };
  const tokenMetadata = ALL_THEME_CSS_VARIABLES.map((entry) => ({
    name: entry.token,
    cssVar: entry.cssVar,
    ...(entry.derived ? {derived: true} : {}),
    ...(entry.optional ? {optional: true} : {}),
  }));
  const document = {
    schemaVersion: 1,
    tokens: tokenMetadata,
    contrastPairs: PALETTE_CONTRAST_PAIRS,
    defaults,
    derivedDefaults,
    scale: SCALE,
  };
  const tokenPath = join(outputRoot, tokenContractPath);
  const sdkTokensPath = join(outputRoot, 'frontend/sdk/src/tokens.ts');
  const sdkCssPath = join(outputRoot, 'frontend/sdk/src/tokens.css');
  const goThemeTokensPath = join(outputRoot, generatedGoThemeTokensPath);

  mkdirSync(dirname(tokenPath), {recursive: true});
  mkdirSync(dirname(sdkTokensPath), {recursive: true});
  mkdirSync(dirname(goThemeTokensPath), {recursive: true});
  writeFileSync(tokenPath, `${JSON.stringify(document, null, 2)}\n`);
  writeFileSync(sdkTokensPath, renderTs());
  writeFileSync(sdkCssPath, renderCss());
  writeFileSync(goThemeTokensPath, renderGoThemeTokens());
}

export function generateContracts(options: GenerateContractsOptions): void {
  const repoRoot = resolve(options.repoRoot);
  const outputRoot = resolve(options.outputRoot ?? repoRoot);

  generateManifestSchema({repoRoot, outputRoot});
  generateRepositoryIndexSchema({repoRoot, outputRoot});
  generateEventContracts({repoRoot, outputRoot});
  generateDaemonErrorCodeContracts({repoRoot, outputRoot});
  generateGoCapabilities({repoRoot, outputRoot});
  generateGoBackendValues({repoRoot, outputRoot});
  generateGoBuiltinPluginNames({repoRoot, outputRoot});
  generateGoContentSecurityPolicy({repoRoot, outputRoot});
  generateMwsMemberSchema({repoRoot, outputRoot});
  generateRciSessionStatusCategories({repoRoot, outputRoot});
  generateTokenBindings({repoRoot, outputRoot});
  generateSharedDependencyContracts(repoRoot, outputRoot);

  for (const mapping of fixtureMappings) {
    const sourceRoot = join(mapping.source === 'contracts/protocol' ? outputRoot : repoRoot, mapping.source);

    for (const destination of mapping.destinations) {
      copyDirectory(sourceRoot, join(outputRoot, destination), mapping.include);
    }
  }

  for (const destination of backendWebSocketCloseCodeDestinations) {
    const outputPath = join(outputRoot, destination);

    mkdirSync(dirname(outputPath), {recursive: true});
    copyFileSync(join(repoRoot, backendWebSocketCloseCodesPath), outputPath);
  }

  // The daemon and the mws-page backend apply the same MAC rule; both test it
  // against a copy of this single shared table.
  const mwsMacAddressCasesPath = join(repoRoot, 'contracts/mws-member/mac-addresses.json');

  for (const destination of mwsMacAddressCaseDestinations) {
    const outputPath = join(outputRoot, destination);

    mkdirSync(dirname(outputPath), {recursive: true});
    copyFileSync(mwsMacAddressCasesPath, outputPath);
  }

  const clientLinkCasesPath = join(repoRoot, 'contracts/clients/link-cases.json');

  for (const destination of clientLinkCaseDestinations) {
    const outputPath = join(outputRoot, destination);

    mkdirSync(dirname(outputPath), {recursive: true});
    copyFileSync(clientLinkCasesPath, outputPath);
  }

  // Go owns the service table (pluginhost/services); the CLI reads this copy to warn about unknown services.
  const cliHostServicesOutput = join(outputRoot, cliHostServicesPath);

  mkdirSync(dirname(cliHostServicesOutput), {recursive: true});
  copyFileSync(join(repoRoot, hostServicesPath), cliHostServicesOutput);

  // The CLI uses the Nim SDK's supported services to validate native-guest declarations.
  const cliNimBackendServicesOutput = join(outputRoot, cliNimBackendServicesPath);

  mkdirSync(dirname(cliNimBackendServicesOutput), {recursive: true});
  copyFileSync(join(repoRoot, nimBackendServicesPath), cliNimBackendServicesOutput);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const repoRoot = resolve(import.meta.dirname, '../..');

  generateContracts({repoRoot});
  console.log(`Generated contract outputs from ${relative(process.cwd(), repoRoot) || '.'}`);
}
