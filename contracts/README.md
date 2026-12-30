# mndw contract corpus

`contracts/` owns language-neutral evidence. Runtime authorities remain in
their language-specific packages:

```text
frontend/sdk-internal/src/manifest-schema.ts
  → contracts/manifest/manifest.schema.json
  → frontend/sdk/manifest.schema.json

frontend/sdk-internal/src/content-security-policy.ts
  → daemon/mndwd/internal/httpx/content_security_policy_generated.go

contracts/csp
  → daemon/mndwd/internal/frontend/testdata/csp

contracts/manifest/fixtures
  → frontend/sdk/fixtures/manifests
  → daemon/contracts-go/fixtures/manifests

frontend/sdk-internal/src/repository-index-schema.ts
  → contracts/repository/index.schema.json

contracts/repository/fixtures
  → tooling/cli/fixtures/repository
  → daemon/mndwd/internal/pluginrepo/testdata/repository
  → daemon/contracts-go/repository/testdata/repository
  (its draft/ folder, the authors' service contract in repository/authors-api.md, goes only to tooling/cli/fixtures/repository/draft and daemon/contracts-go/repository/drafttest/corpus)

plugins/builtin/*/manifest.json (`name`)
  → daemon/contracts-go/repository/builtin_names_generated.go

contracts/palette/fixtures
  → frontend/sdk/fixtures/palettes
  → daemon/mndwd/internal/palette/fixtures/palettes

tooling/palette-core metadata + palette authority
  → contracts/tokens.json
  → frontend/sdk/src/tokens.ts
  → frontend/sdk/src/tokens.css
  → daemon/mndwd/internal/palette/theme_tokens_generated.go

frontend/sdk-internal/src/shared-dependencies.ts
  → contracts/protocol/shared-deps.json
  → contracts/protocol/*.golden.json

daemon/mndwd/internal/httpx/error.go (`Code*` constants and doc comments)
  → contracts/protocol/error-codes.json
  → frontend/sdk/src/daemon-error-code.generated.ts
  → frontend/host/src/services/daemon-error-code.generated.ts

contracts/protocol/*.golden.json
  → daemon/contracts-go/fixtures/protocol

contracts/protocol/backend-websocket-close-codes.json
  → frontend/sdk/fixtures/protocol
  → daemon/contracts-go/fixtures/protocol

contracts/mws-member/fixtures
  → frontend/sdk/fixtures/mws-members
  → daemon/mndwd/internal/mwsmembers/fixtures

contracts/mws-member/mac-addresses.json
  → daemon/mndwd/internal/mwsmembers/testdata
  → plugins/builtin/mws-page/backend/internal/persistent/testdata

contracts/clients/link-cases.json
  → frontend/host/src/services/domain/clients/fixtures/contract/link-cases.json
  → daemon/mndwd/internal/clientlinks/testdata/link-cases.json

contracts/clients/fixtures
  → daemon/mndwd/internal/clientlinks/fixtures

The `contracts/clients/fixtures` goldens (the connection-memory wire shapes) are produced by the Go handler:
regenerate them with `go test ./internal/clientlinks -run TestHandlerWireGoldens -update` from `daemon/mndwd`, then
run `pnpm generate-contracts`.

The Zod member schema in `frontend/sdk-internal/src/mws-member-schema.ts` owns member
input shape and eligibility precedence. The Go sessionmanager snapshot plus
handler JSON projection owns the capability-report shape; host runtime
validation consumes generated capability fixtures rather than becoming a
second report authority. Go `rcisession/status.Values()` generates the shared
failure-category JSON and TypeScript `as const` contract.

contracts/rci-session/fixtures/capability
  → frontend/host/src/services/fixtures/rci-session/capability
  → daemon/mndwd/internal/rcisession/testdata/capability

frontend/sdk/src/capabilities.ts (PERSISTENT_RCI_CAPABILITIES, EVENT_CAPABILITY_PATTERN),
reached by build tooling through `frontend/sdk-internal/src/sdk-source.ts`
  → daemon/contracts-go/manifest/capabilities_generated.go

frontend/sdk-internal/src/manifest-schema.ts (BACKEND_RUNTIMES, BACKEND_TRANSPORTS, BACKEND_ACCESSES)
  → daemon/contracts-go/manifest/backend_values_generated.go

frontend/sdk/src/event-schema.ts
  → contracts/events/events.schema.json
  → daemon/contracts-go/events/events.go

contracts/events/fixtures
  → frontend/sdk/fixtures/events
  → daemon/contracts-go/fixtures/events
  → daemon/mndwd/internal/events/fixtures

contracts/hooks
  → daemon/mndwd/internal/events/fixtures/hooks

contracts/mgmt/fixtures
  → daemon/mndwd/internal/mgmt/fixtures/mgmt
  → frontend/host/src/runtime/fixtures/mgmt

contracts/history/fixtures
  → daemon/mndwd/internal/telemetry/history/api/fixtures
  → frontend/sdk/fixtures/history

contracts/redact/fixtures
  → daemon/mndwd/internal/redact/fixtures
  → frontend/host/src/services/fixtures/redact

contracts/routing.md records runtime route ownership; it is descriptive, not a
second router configuration.
```

The error-code generator marks `userFacing` when a `Code*` identifier appears
in non-test Go source under `daemon/mndwd`. The host catalog-parity test checks
that every such code has a message key and non-empty English and Russian copy.

Manifest validation remains Zod-owned at runtime. JSON Schema is an
editor/tooling output. Go and TypeScript tests consume generated copies of
fixtures; neither binding mounts or imports files from another module. The
MAC address table (`contracts/mws-member/mac-addresses.json`) pins one address
rule for the daemon and the mws-page backend: both run the same table in
their tests.

The signed repository index is owned by
`frontend/sdk-internal/src/repository-index-schema.ts`. Its Zod authority
generates the JSON Schema; the canonical index and real-usign signature
fixtures are copied to the CLI, daemon and contracts-go test trees.

Every `version` in `shared-dependencies.ts` must equal the exact version of the
package the host bundles. `frontend/host/scripts/bundle-shared.ts` checks this
before it builds (all specifiers, subpaths and co-bundled entries, resolved the
way esbuild resolves them) and fails with the package, the declared version and
the resolved version. After a dependency update, run the host `bundle-shared`
script, edit the stamps it reports, then run `pnpm generate-contracts`.

Run `pnpm generate-contracts` from repository root after changing an authority
or a canonical fixture. The command copies files in sorted order and rewrites
only its generated destinations. `pnpm generate-manifest-schema` remains a
manifest-schema compatibility wrapper.

`contracts/mgmt/fixtures` is golden evidence for the management list-entry wire
shape. The Go handler test (`internal/mgmt/wire_contract_test.go`) seeds fixed
state and requires `GET /api/mgmt/list` and
`POST /api/mgmt/capability` to match the golden evidence. The host test
(`frontend/host/src/runtime/mgmt-wire-contract.test.ts`) requires each golden to
decode losslessly; that is the cross-language gate. A Go reflection test
requires every JSON field of `ListEntry` (nested types included) to appear in at
least one golden, so a new optional field must be seeded before it can pass.
`enums.json` is handwritten:
`source`, `approval`, and `runtimeState` must equal the daemon constants (the Go
test finds them by parsing `internal/state` and `internal/backend`) and the host
Zod enums. `errorCodes` lists only codes the host maps specially, not every code.

SDK and Go tests check their WebSocket close-code constants against the generated
copies of `contracts/protocol/backend-websocket-close-codes.json`.

When the wire shape changes, update the Go struct and the Zod schema, then
regenerate the goldens and review the diff:

    (cd daemon/mndwd && GOCACHE="$PWD/../../.cache/go-build" go test ./internal/mgmt -run TestWireGoldenFixtures -update)
    pnpm generate-contracts

`contracts/redact/fixtures` holds the secret-redaction examples in four files, one per rule group:
`header.json`, `named-value.json`, `bare-credential.json` and `lines.json`. Each file is a list of cases with a
`name` that states the rule, an `input`, and the `expected` redacted text (`[REDACTED]` is the marker). The two
readers are `daemon/mndwd/internal/redact/redact_test.go` (`TestRedactFixtures`) and
`frontend/host/src/services/diagnostics.service.test.ts` (`diagnostics redaction fixtures`); both read every `.json`
file in the folder and every case in it, so a new case is a new entry in the file of its rule, with no test edit.
Refresh the two copies with `pnpm generate-contracts` after adding or editing a case.

The host to guest frame grammar is in `hostproto/README.md`, and `hostproto/fixtures/*.json` holds language-neutral
wire transcripts. Each frame stores its exact bytes as hex, so the Go, Nim and Zig codecs can replay the same contract.
