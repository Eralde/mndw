# Plugin repository wire contract

The publisher writes the site folder and prints the Git commands for review; it does not commit or push.

A repository is a directory of static files. Its **address** is an `http` or `https` URL that ends with `/` and has no
user info, query or fragment. The device reads three kinds of file:

```text
<address>index.json
<address>index.json.sig
<archive base><path>          (path from the index; see "Archive address")
```

The same address rule applies to `repository.archiveBase` in the index and to the address in the device settings. An
address without a trailing slash is refused, never completed.

## Rules that apply to the whole contract

- Format version 1 describes `index.json`. If the top-level value is a JSON object whose `formatVersion` is a JSON
  number other than `1` (`0`, `2` and `1.5` included), the result is `unsupported-format` and nothing else is checked.
  A missing `formatVersion`, or one that is not a number (`"1"`), is `invalid`.
- Unknown JSON fields are ignored at every index level. So is an unknown key in `archives`: a target this release does
  not know is skipped, and the rest of the index keeps working. A breaking change increments `formatVersion`.
- Integers are written without a fraction or an exponent (`42`, not `42.0` or `4.2e1`). Field names are matched
  exactly, with the case shown here. Duplicate object member names are invalid at every depth. The device Go parser
  and the CLI strict JSON reader reject them; the CLI scans after `JSON.parse`, so last-member-wins does not apply.
- Every time is `YYYY-MM-DDTHH:MM:SSZ`: UTC, whole seconds, a literal `Z`, and a real calendar time. No offset, no
  missing seconds, no fraction.
- `plugins` may be empty and a plugin's `versions` may be empty; both are valid and mean "nothing to offer".
- `manifest` must be a JSON object. Index parsing does not look inside it; the device runs its own manifest validator
  on each version.
- A reader that writes the index again (the publisher) keeps unknown fields it did not understand.

## Signature

`index.json.sig` is a detached Ed25519 signature in the usign file format. It covers the exact bytes of `index.json`;
clients never parse and re-serialize before checking it. A verifier is configured with one or more public keys and a
list of revoked key ids, and does this, in this order:

1. The file is two lines separated by `\n` (one final `\n` is allowed). The first starts with `untrusted comment: `;
   the rest of that line is ignored. The second is base64.
2. The base64 decodes (and encodes back to the same text) to exactly 74 bytes. Bytes 0..1 are `Ed`.
3. The key id is bytes 2..9 as 16 lowercase hex characters (what `usign -F` prints). A revoked id is refused. A key
   with no configured key of that id is refused.
4. Ed25519 verification of bytes 10..73 over the raw bytes of `index.json` with that key.

A public key is one usign `.pub` payload: 42 bytes, `Ed`, the key id (8 bytes, taken from the file; usign writes it
at random and it is not computed from the key) and the 32-byte key. In the device settings and in the compiled
defaults it is the base64 line (the second line of the `.pub` file) without the comment line. A key that does not
decode to 42 bytes starting with `Ed` is refused.

This is stricter than `usign -V` in one way: the comment line must have its prefix. Every refusal gives the one
repository result `bad-signature`. `fixtures/signatures/expected.json` lists the vectors, one defect each, with the
reason a verifier reports.

## Index fields

The canonical examples are in `fixtures/index/valid/`; the rejected and unsupported files are in `invalid/` and
`unsupported/`, and `fixtures/index/expected.json` gives for each the issue path (invalid) or the format number
(unsupported). Each invalid file has one defect and one issue.

| Field | Contract |
| --- | --- |
| `formatVersion` | The number `1`. |
| `repository` | `name`, `homepage` (http or https URL), optional `archiveBase` (an address, see above). |
| `serial` | Integer of 1 or more, increased for each publication. |
| `generatedAt`, `expiresAt` | Times. Expiry is a warning, not an install block. |
| `revokedKeys` | Required. Unique key ids, each 16 lowercase hex characters. |
| `plugins` | Plugin entries; names are unique in the index. |

Each plugin has `name` (the manifest's name rule), `author {id, name}` (`id` matches `^[a-z0-9][a-z0-9-]*$`, because
the public pages use it as a folder name), `source` (an `https` URL), `license`, and `versions`. Each version has
`version` (the manifest's SemVer rule; versions are unique within a plugin), `mndw` (compatibility level: `0` or
`0.N` with no leading zeros, or `N` with no leading zeros), `publishedAt`, `sourceCommit` (40 or 64 lowercase hex),
`manifest`, `texts` with `en` and `ru` (each `label`, optional `description`; other locales are allowed and ignored),
`archives`, and optional `yanked {reason, security}` (an explicit `null` is invalid).

`archives` holds archive records under `aarch64`, `mips`, `mipsel` or `any`. Unknown keys are ignored. At least one
known target must remain, and `any` must be the only known target when present. A device ignores an unknown key even
next to `any`; the publisher (`mndw repo entry`, `mndw repo publish`) never writes `any` beside another key. An archive
record has `path`, `size`
(integer from 1 to 10485760) and `sha256` (64 lowercase hex characters).

A yanked version keeps its archive records in the signed index, even after the publisher removes its archive files
from the site. Readers accept a missing archive only when its version is yanked; a present archive is still checked
against its recorded size and SHA-256.

### Archive address

`path` is one or more segments joined by `/`. Each segment uses only `A-Z a-z 0-9 . _ + -`, and no segment is `.` or
`..`. (`+` is there for versions with build metadata.) `%`, `?`, `#`, `:`, `\`, spaces and control characters are
outside the set, so a path can neither climb, nor carry a scheme, nor change meaning when parsed as a URL.

The archive URL is the string `archiveBase` (when present) or the repository address (when not), followed by `path`.
Both end with `/` and `path` starts with a segment, so string joining and URL resolution give the same URL. A
publisher writes `archives/<name>/<version>/<name>-<version>-<target>.zip`.

### Compatibility level

`fixtures/levels.json` maps an SDK version string to its level, or `null` when it has none; it is the table for the
level rule (npm caret: `0.N` for majors of 0, `N` otherwise). It includes the odd inputs (`0.7beta`, `01.2.3`,
`" 0.7.0 "`). The TypeScript function `compatibilityLevelOf` runs the table; the host's own copy of the rule does not
read it yet. A device whose version is `dev` treats every level as compatible; that case is not in the table.

## Management API

All routes require the existing management session. POST routes also require the existing CSRF protection. JSON
errors use the standard `{ "error": { "code", "message", "detail?" } }` envelope. The host applies its default 5 s
timeout to `GET` routes; the longer limits are noted per route.

### Status object

Returned by `GET /api/mgmt/repository`, `POST .../settings` and `POST .../refresh`
(`../mgmt/fixtures/repository-status*.json`):

| Field | Meaning |
| --- | --- |
| `address` | The active address, or `null` when none is configured (`result` is then `not-configured`). |
| `keyId` | The id of the key that verified the stored index, or `null` when no verified index is stored. |
| `isDefault` | The settings use the compiled default. |
| `checkedAt` | The last time a check ended with a result, UTC, or `null` for `never`. After a reboot it may be older than the last check. |
| `expiresAt` | `expiresAt` of the stored verified index, or `null` when none is stored. |
| `result` | `never` (configured, not yet checked), `ok`, `not-configured`, `unreachable`, `tls-roots-missing`, `clock-not-set`, `bad-signature`, `invalid`, `unsupported-format`, or `older-than-seen`. |
| `stale` | The stored index is past `expiresAt` while the device clock is set. The UI shows `expiresAt` as the date. |

### `GET /api/mgmt/repository`

Returns the status object without fetching.

### `POST /api/mgmt/repository/settings`

Set an address. `publicKey` is optional; when absent, the device trusts the compiled default keys. A supplied key must
be a parseable usign public key:

If the device has no compiled or configured default repository key, an address-only request is refused with `BAD_REQUEST` and `detail: "publicKey"`.

```json
{"address":"https://mirror.example.org/plugins/"}
```

To use a different key:

```json
{"address":"https://mirror.example.org/plugins/","publicKey":"RWR68sNdr70Wum0IZKhveb+62dcLXhqS2YTb5mLIG+/R+KFH7IZaatPf"}
```

Return to the compiled default:

```json
{"useDefault":true}
```

`useDefault` with `address` or `publicKey` is `BAD_REQUEST`, and so are an address that breaks the address rule and a
key that breaks the key rule; `detail` names the field. Success answers 200 with the status object. After a switch
the result is `never`, the catalog is empty, and the per-key serials are kept.
A switch first waits for a running refresh to end (the daemon's deadline is 20 seconds), so the host allows 30,
as for refresh.

### `POST /api/mgmt/repository/refresh`

No request body. Always HTTP 200 with the status object, including when the refresh fails; a failed refresh keeps the
last verified index. The daemon's deadline is 20 seconds; the host allows 30. The daemon reads at most 1 MiB of
`index.json` and 4 KiB of `index.json.sig`, follows at most 5 redirects, and refuses a redirect from `https` to
`http`.

### `GET /api/mgmt/repository/catalog`

Returns the stored verified catalog without fetching (`../mgmt/fixtures/repository-catalog*.json`):
`checkedAt`, `expiresAt`, `stale` and `result` as in the status object, and `plugins`, empty when no verified index is
stored. A plugin is not listed when it has no version that is not yanked and not lower than the installed one. A
plugin whose offered version is not installable (`needs-newer-mndw`, `no-archive-for-this-device`) is still listed. A
plugin whose installed version is the newest stays listed, as `installed` with `updateAvailable: false`.

Each row is the offer for this device. Among the versions that are not yanked and not lower than the installed one,
the offered version is the first that exists in this order, taking the highest SemVer version within a step:

1. a version whose `mndw` level equals this device's level (`compatibility` `ok`);
2. a version of a lower level (`built-for-older-mndw`);
3. a version of a higher level (`needs-newer-mndw`; listed, not installable).

A version whose manifest this device's validator refuses counts as a higher level, so it never takes steps 1 or 2
from a version the device can read. A device whose version is `dev` treats every level as step 1. A row has:

Versions without an archive for this device sort after all three level steps, so an installable offer takes precedence
over a newer version that this device cannot install.

| Field | Meaning |
| --- | --- |
| `name`, `author`, `source`, `license`, `version`, `mndw`, `texts` | From the index, for the offered version. |
| `archive` | `{target, path, size, sha256}` of the archive for this device: its own target, else `any`. `null` only when `compatibility` is `no-archive-for-this-device`. A backend plugin shows `target` other than `any`. |
| `compatibility` | `ok`; `built-for-older-mndw` (installable, with a warning); `needs-newer-mndw` (level above this device's, or a manifest its validator refuses); `no-archive-for-this-device`. |
| `installState` | `not-installed`; `installed` (the stored origin key id is one of the keys configured for the active repository, so a switch from one key to another of the same repository keeps it); `installed-from-file`; `other-repository` (installed from a repository, and the origin key id is not one of those keys); `builtin` (not installable). |
| `installedVersion` | The installed version, or `null` when `installState` is `not-installed` or `builtin`. |
| `updateAvailable` | `true` only for `installed` when the offered version is higher than `installedVersion`. |

The row carries no manifest and no capability summary in phase 1; "has a backend" is `archive.target !== 'any'`.
Yanked versions are never offered, and phase 1 does not warn about an installed yanked version.

### `POST /api/mgmt/repository/install`

```json
{"name":"sample-widget","version":"1.2.3"}
```

`version` must be the offered version of that plugin. The daemon uses the stored verified index only; it does not
fetch it. That works while the last refresh failed, and while the index is past `expiresAt`, as long as a verified
copy exists. It downloads the archive (at most the declared size and 10 MiB; the daemon gives up after 120 seconds;
the host sets no deadline), checks size and SHA-256, checks that the archive's `manifest.json` has the requested name
and version and equals the index's manifest, then passes the archive through the existing install pipeline with origin
`registry`. A plugin installed from a file (`installed-from-file`), another repository (`other-repository`), or at a
lower installed version goes through the update staging path as with upload. The daemon answers HTTP 202: a new plugin,
with or without a backend, and an update await approval, and nothing of the plugin runs or is served until then. The
body is the management list entry. (A daemon older than this rule answered 201 for a plugin without a backend that
it installed at once; the host still reads 201 as installed.)

| Code | HTTP | Meaning |
| --- | --- | --- |
| `REPOSITORY_NOT_CONFIGURED` | 409 | No repository address and key are configured. |
| `REPOSITORY_UNAVAILABLE` | 503 | No verified index is stored. `detail` is the bare `result` string, such as `unreachable`. |
| `REPOSITORY_VERSION_NOT_FOUND` | 404 | The name is not in the index, or the version is not the offered one (yanked, lower than the installed one, or not the newest). |
| `REPOSITORY_INCOMPATIBLE` | 422 | `compatibility` is `needs-newer-mndw` or `no-archive-for-this-device`. |
| `REPOSITORY_DOWNLOAD_FAILED` | 502 | The archive request failed, timed out, or was longer than declared. |
| `REPOSITORY_ARCHIVE_MISMATCH` | 502 | Size, digest, manifest identity or manifest content differs from the signed index. |

A builtin name answers `CONFLICT` (409), as upload does. A bad body is `BAD_REQUEST`. After the download the
existing upload errors can also come back (`INVALID_ZIP`, `MANIFEST_INVALID`, `UNSUPPORTED_MANIFEST_VERSION`,
`BACKEND_ARCH_MISMATCH`, `STORAGE_FULL`).

## Fixture map

`../mgmt/fixtures/repository-*.json` pin the management wire examples: a status with every field set, one never
checked (`null` fields), and one stale; a catalog for a device of level `0.7` with a row for each install state and
compatibility value, a plugin that has both a `0.7` and a `0.8` version (the row offers the `0.7` one), an installed
plugin that is already the newest, and an empty catalog; and the hand-written `repository-enums.json`. `pnpm generate-contracts` copies them to the Go and host
fixture directories, and the index and signature corpus (`fixtures/`) to the CLI and daemon fixture directories.
The Go goldens are rewritten by the handler tests' `-update` flag; host tests should decode, not compare bytes.
