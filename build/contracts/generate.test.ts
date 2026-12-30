import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import assert from 'node:assert/strict';

import * as generator from './generate.js';
import {collectBuiltinPluginNames, generateContracts} from './generate.js';
import {createProtocolDocuments} from './generate-shared-deps.js';

type JsonSchema = Record<string, unknown>;
type GoType = (schema: JsonSchema, path: string) => string;

const getGoType = (): GoType => {
  const goType = (generator as unknown as Record<string, unknown>).goType;

  assert.equal(typeof goType, 'function', 'goType must be exported for focused tests');

  return goType as GoType;
};

const repoRoot = resolve(import.meta.dirname, '../..');

const generatedDirectories = [
  'frontend/sdk/fixtures/manifests',
  'daemon/contracts-go/fixtures/manifests',
  'tooling/cli/fixtures/i18n-packages',
  'daemon/mndwd/internal/mgmt/fixtures/i18n-packages',
  'frontend/sdk/fixtures/palettes',
  'daemon/mndwd/internal/palette/fixtures/palettes',
  'daemon/contracts-go/fixtures/protocol',
  'frontend/sdk/fixtures/mws-members',
  'daemon/mndwd/internal/mwsmembers/fixtures',
  'frontend/host/src/services/fixtures/rci-session/capability',
  'daemon/mndwd/internal/rcisession/testdata/capability',
  'frontend/sdk/fixtures/events',
  'daemon/contracts-go/fixtures/events',
  'daemon/mndwd/internal/events/fixtures',
  'daemon/mndwd/internal/mgmt/fixtures/mgmt',
  'frontend/host/src/runtime/fixtures/mgmt',
  'daemon/mndwd/internal/telemetry/history/api/fixtures',
  'frontend/sdk/fixtures/history',
  'daemon/mndwd/internal/redact/fixtures',
  'frontend/host/src/services/fixtures/redact',
  'frontend/host/src/services/domain/clients/fixtures/contract',
  'daemon/mndwd/internal/clientlinks/fixtures',
  'daemon/mndwd/internal/frontend/testdata/csp',
] as const;

const listFiles = (root: string, current = ''): string[] => {
  const files: string[] = [];

  for (const entry of readdirSync(join(root, current)).sort()) {
    const relativePath = join(current, entry);
    const absolutePath = join(root, relativePath);

    if (statSync(absolutePath).isDirectory()) {
      files.push(...listFiles(root, relativePath));
    } else {
      files.push(relativePath);
    }
  }

  return files;
};

const repositoryFixtureDestinations = [
  'tooling/cli/fixtures/repository',
  'daemon/mndwd/internal/pluginrepo/testdata/repository',
  'daemon/contracts-go/repository/testdata/repository',
] as const;

// The authors' service corpus goes to the CLI and to the Go module's embedded folder only.
const repositoryDraftDestinations = [
  'tooling/cli/fixtures/repository/draft',
  'daemon/contracts-go/repository/drafttest/corpus',
] as const;

const repositoryManagementFixtureNames = [
  'repository-status.json',
  'repository-status-never.json',
  'repository-status-stale.json',
  'repository-catalog.json',
  'repository-catalog-empty.json',
  'repository-enums.json',
] as const;

const repositoryFixtureGeneratedPaths = listFiles(join(repoRoot, 'contracts/repository/fixtures'))
  .flatMap((file) => {
    const [first = '', ...rest] = file.split(sep);

    return first === 'draft'
      ? repositoryDraftDestinations.map((directory) => {
        return {outputPath: join(directory, ...rest), sourcePath: join('contracts/repository/fixtures', file)};
      })
      : repositoryFixtureDestinations.map((directory) => {
        return {outputPath: join(directory, file), sourcePath: join('contracts/repository/fixtures', file)};
      });
  });

const repositoryManagementFixtureGeneratedPaths = repositoryManagementFixtureNames.flatMap((filename) => [
  {
    outputPath: join('daemon/mndwd/internal/mgmt/fixtures/mgmt', filename),
    sourcePath: join('contracts/mgmt/fixtures', filename),
  },
  {
    outputPath: join('frontend/host/src/runtime/fixtures/mgmt', filename),
    sourcePath: join('contracts/mgmt/fixtures', filename),
  },
]);

const historyFixtureGeneratedPaths = [
  'daemon/mndwd/internal/telemetry/history/api/fixtures/auto-step-cases.json',
  'frontend/sdk/fixtures/history/auto-step-cases.json',
].map((outputPath) => {
  return {outputPath, sourcePath: 'contracts/history/fixtures/auto-step-cases.json'};
});

const generatedPaths = [
  'contracts/manifest/manifest.schema.json',
  'contracts/repository/index.schema.json',
  'contracts/protocol/shared-deps.json',
  'contracts/protocol/error-codes.json',
  ...Object.keys(createProtocolDocuments()).map((file) => join('contracts/protocol', file)),
  'contracts/tokens.json',
  'frontend/sdk/manifest.schema.json',
  'contracts/mws-member/mws-member.schema.json',
  'contracts/rci-session/status-categories.json',
  'frontend/host/src/services/rci-session-status-categories.ts',
  'frontend/sdk/src/tokens.ts',
  'frontend/sdk/src/tokens.css',
  'daemon/mndwd/internal/palette/theme_tokens_generated.go',
  'contracts/events/events.schema.json',
  'daemon/contracts-go/events/events.go',
  'daemon/contracts-go/manifest/capabilities_generated.go',
  'daemon/contracts-go/manifest/backend_values_generated.go',
  'daemon/contracts-go/repository/builtin_names_generated.go',
  'daemon/mndwd/internal/httpx/content_security_policy_generated.go',
  'frontend/sdk/src/daemon-error-code.generated.ts',
  'frontend/host/src/services/daemon-error-code.generated.ts',
  ...generatedDirectories.flatMap((directory) =>
    listFiles(join(repoRoot, directory)).map((file) => join(directory, file))
  ),
].map((relativePath) => {
  return {outputPath: relativePath, sourcePath: relativePath};
}).concat(
  listFiles(join(repoRoot, 'contracts/hooks')).map((file) => {
    return {
      outputPath: join('daemon/mndwd/internal/events/hookfixtures', file),
      sourcePath: join('contracts/hooks', file),
    };
  }),
  {
    outputPath: 'daemon/contracts-go/fixtures/protocol/backend-websocket-close-codes.json',
    sourcePath: 'contracts/protocol/backend-websocket-close-codes.json',
  },
  {
    outputPath: 'frontend/sdk/fixtures/protocol/backend-websocket-close-codes.json',
    sourcePath: 'contracts/protocol/backend-websocket-close-codes.json',
  },
  {
    outputPath: 'daemon/mndwd/internal/mwsmembers/testdata/mac-addresses.json',
    sourcePath: 'contracts/mws-member/mac-addresses.json',
  },
  {
    outputPath: 'plugins/builtin/mws-page/backend/internal/persistent/testdata/mac-addresses.json',
    sourcePath: 'contracts/mws-member/mac-addresses.json',
  },
  {
    outputPath: 'plugins/builtin/mws-page/src/fixtures/mac-addresses.json',
    sourcePath: 'contracts/mws-member/mac-addresses.json',
  },
  {
    outputPath: 'frontend/host/src/services/domain/mws/fixtures/contract/mac-addresses.json',
    sourcePath: 'contracts/mws-member/mac-addresses.json',
  },
  {
    outputPath: 'tooling/cli/src/host-services.generated.json',
    sourcePath: 'contracts/hostproto/host-services.json',
  },
  {
    outputPath: 'daemon/mndwd/internal/clientlinks/testdata/link-cases.json',
    sourcePath: 'contracts/clients/link-cases.json',
  },
)
  .concat(repositoryFixtureGeneratedPaths, repositoryManagementFixtureGeneratedPaths, historyFixtureGeneratedPaths);

const testUnsupportedGoSchemas = (): void => {
  const goType = getGoType();
  const unsupportedSchemas: readonly JsonSchema[] = [
    {anyOf: [{type: 'string'}]},
    {enum: [1, 2]},
    {type: ['string', 'null']},
  ];

  assert.equal(goType({enum: ['one', 'two']}, 'payload field test.value'), 'string');
  assert.equal(
    goType({type: 'object', additionalProperties: {type: 'string'}}, 'payload field test.texts'),
    'map[string]string',
  );

  for (const schema of unsupportedSchemas) {
    assert.throws(
      () => goType(schema, 'payload field test.value'),
      /unsupported JSON schema construct at payload field test\.value/,
    );
  }
};

const testBuiltinPluginNameErrors = (): void => {
  const withRepoRoot = (run: (root: string) => void): void => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-builtin-names-'));

    try {
      run(root);
    } finally {
      rmSync(root, {force: true, recursive: true});
    }
  };
  const writeManifest = (root: string, plugin: string, contents: string): string => {
    const pluginDir = join(root, 'plugins', 'builtin', plugin);
    const manifestPath = join(pluginDir, 'manifest.json');

    mkdirSync(pluginDir, {recursive: true});
    writeFileSync(manifestPath, contents);

    return manifestPath;
  };

  for (const contents of ['{', 'null', '[]']) {
    withRepoRoot((root) => {
      const manifestPath = writeManifest(root, 'broken', contents);

      assert.throws(
        () => collectBuiltinPluginNames(root),
        (error: unknown) => error instanceof Error && error.message.includes(manifestPath),
        `manifest error must name ${manifestPath}`,
      );
    });
  }

  withRepoRoot((root) => {
    const firstPath = writeManifest(root, 'first', '{"name":"same-name"}');
    const secondPath = writeManifest(root, 'second', '{"name":"same-name"}');

    assert.throws(
      () => collectBuiltinPluginNames(root),
      (error: unknown) => {
        if (!(error instanceof Error)) {
          return false;
        }

        return error.message.includes(firstPath) && error.message.includes(secondPath);
      },
      'duplicate name error must name both manifests',
    );
  });
};

const assertBuiltinPluginNamesFresh = (): void => {
  const root = join(repoRoot, 'plugins/builtin');
  const manifestNames = readdirSync(root)
    .filter((entry) => statSync(join(root, entry)).isDirectory() && existsSync(join(root, entry, 'manifest.json')))
    .map((entry) => {
      const manifest = JSON.parse(readFileSync(join(root, entry, 'manifest.json'), 'utf8')) as {name: string};

      return manifest.name;
    })
    .sort();
  const committedPath = join(repoRoot, 'daemon/contracts-go/repository/builtin_names_generated.go');
  const committedNames = [...readFileSync(committedPath, 'utf8').matchAll(/^\t\t"([^"]+)",$/gm)].map((match) =>
    match[1]
  );

  assert.deepEqual(
    committedNames,
    manifestNames,
    'built-in plugin names are stale; run pnpm generate-contracts',
  );
};

const run = (): void => {
  testUnsupportedGoSchemas();
  testBuiltinPluginNameErrors();

  const outputRoot = mkdtempSync(join(tmpdir(), 'mndw-contracts-'));
  const legacyGeneratedPath = join(outputRoot, 'daemon/contracts-go/manifest/permissions_generated.go');

  mkdirSync(join(outputRoot, 'daemon/contracts-go/manifest'), {recursive: true});
  writeFileSync(legacyGeneratedPath, 'stale generated file');

  const staleRepositoryFiles = [
    ...repositoryFixtureDestinations.map((directory) => join(directory, 'stale.json')),
    ...repositoryFixtureDestinations.map((directory) => join(directory, 'draft', 'stale.json')),
    ...repositoryDraftDestinations.map((directory) => join(directory, 'stale.json')),
  ];

  for (const stale of staleRepositoryFiles) {
    mkdirSync(join(outputRoot, stale, '..'), {recursive: true});
    writeFileSync(join(outputRoot, stale), 'stale');
  }

  generateContracts({repoRoot, outputRoot});
  assertBuiltinPluginNamesFresh();

  for (const stale of staleRepositoryFiles) {
    assert.equal(existsSync(join(outputRoot, stale)), false, `${stale} must be removed`);
  }

  for (
    const directory of repositoryFixtureDestinations.filter((destination) => !destination.startsWith('tooling/cli'))
  ) {
    assert.equal(
      existsSync(join(outputRoot, directory, 'draft')),
      false,
      `${directory} must not hold the draft corpus`,
    );
  }

  assert.equal(existsSync(legacyGeneratedPath), false, 'legacy generated capability file must be removed');

  const errorCodeContract = JSON.parse(
    readFileSync(join(outputRoot, 'contracts/protocol/error-codes.json'), 'utf8'),
  ) as {errorCodes: Array<{code: string; userFacing: boolean}>};

  for (const code of ['TOO_MANY_REQUESTS', 'history_disabled', 'history_unavailable', 'history_full']) {
    const errorCode = errorCodeContract.errorCodes.find((entry) => entry.code === code);

    assert.equal(errorCode?.userFacing, false, `socket-only ${code} errors must not be user-facing`);
  }

  assert.equal(
    errorCodeContract.errorCodes.find((entry) => entry.code === 'HISTORY_RANGE_TOO_LARGE')?.userFacing,
    false,
    'a history range error is mapped by the SDK, so the host has no message for it',
  );

  for (const {outputPath, sourcePath} of generatedPaths) {
    const expected = readFileSync(join(repoRoot, sourcePath));
    const actual = readFileSync(join(outputRoot, outputPath));

    assert.deepEqual(actual, expected, outputPath);
    // The temp copy always equals its source, so also compare the committed output: a source changed
    // without `pnpm generate-contracts` leaves it stale.
    assert.deepEqual(
      readFileSync(join(repoRoot, outputPath)),
      actual,
      `${outputPath} is stale; run pnpm generate-contracts`,
    );
  }
};

run();
