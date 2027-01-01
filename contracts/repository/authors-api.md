# Authors' service publish contract

mndw publishes plugins from a static repository (see [api.md](api.md)). The owner signs `index.json` on their own
machine with `mndw repo publish`. The **authors' service** is a separate web service where plugin authors submit
versions and an administrator approves them. It never signs and never writes the site. It gives the owner's command
everything approved since the last publication, as a **draft**; the command checks the draft, signs the next index and
writes the site folder.

Three programs use this file: the **service** (its own repository), the **CLI** (`mndw repo publish --from <service>`,
TypeScript in `tooling/cli`), and the Go package `github.com/eralde/mndw/daemon/contracts-go/repository` (the draft
types, `ParseDraft`, and the example drafts in `repository/drafttest`; the service uses it, mndwd does not). A reader
who has seen neither side can write a client or a service from this file and `fixtures/draft/`. A client that
**refuses** stops, writes nothing and tells the user why.

## Rules for the whole contract

- Format 1 describes the draft. If the top-level value is a JSON object whose `formatVersion` is a JSON number other
  than `1` (`0`, `2`, `1.5`), the reader stops with "the service sends draft format N; update the mndw CLI" and looks at
  nothing else. A missing `formatVersion`, or one that is not a number, is `invalid`. (The index rule of api.md.)
- **A new optional field keeps format 1. A new change kind, a new required field or a changed meaning makes format 2.**
  Ownership transfer is not in format 1; it would be a new kind. A reader **refuses an unknown change kind**: it cannot
  tell what such a change does. For a breaking change mndw goes first: the CLI reads both formats, then the service
  sends the new one.
- **Unknown fields.** Outside `index`, every reader ignores them. Inside `index`, the Go parsers ignore them (as the
  device does), but the CLI refuses one, in the base or in the draft, with "written by a newer mndw; update the CLI": it
  signs and writes this file, so it must understand all of it. A new optional index field therefore also goes to the CLI
  first.
- Integers have no fraction or exponent. A writer never sends `41.0`; Go refuses it, and a reader built on `JSON.parse`
  may accept it as `41`. Field names match exactly, with the case shown. Every time is `YYYY-MM-DDTHH:MM:SSZ` (UTC, whole
  seconds, a real calendar time). A document is one JSON value in UTF-8 with nothing after it. Duplicate object member
  names are invalid at every depth. Go `ParseDraft` and `ParseIndex` reject them; the CLI strict JSON reader rejects
  them in drafts and indexes too. It scans after `JSON.parse`, so last-member-wins does not apply. Writers send each
  object member once.
- **Equal** means equal as parsed JSON values: member order, spacing and `1.0` against `1` do not count.
- "The index rules" means api.md and `fixtures/index/`. The draft's `index` is parsed by the same code, except that
  `publishedAt` may be `null` (see "Pending versions").

### Requests

- The service address is `https://<host>[:port]/`. The CLI refuses a path, user info, query or fragment, and refuses
  `http` except for `localhost` and `127.0.0.1` (local tests). All paths below start with `/api/publish/`.
- **Auth.** Every request has `Authorization: Bearer <token>`. The token is an opaque string of printable ASCII without
  spaces, made by an administrator. The CLI reads it from a file, removes one final newline, refuses a file with a CR or
  another character, and sends it as it is. It never takes it from the command line, the environment or a URL, and never
  prints it. The service compares it in constant time and never logs it. Auth is checked before the route: a missing,
  unknown or revoked token is `401 unauthorized` for every path.
- **No redirects.** The service never answers `3xx`; the CLI never follows one, because it would carry the token to
  another address. A `3xx` is a failure.
- Each client request has its own deadline; a deadline that passes is a failure, and nothing is retried by itself. The
  user runs the command again: every `GET` is read-only and the `POST` is safe to repeat.
- A status or error code that this file does not list is a failure; the client shows the status line.

### Caps

| What | Cap | Who checks |
| --- | --- | --- |
| The draft document | 2 MiB (`MaxDraftBytes`) | The service never sends more; `ParseDraft` and the CLI refuse more, and the CLI stops reading at the cap. |
| The index inside a draft | 1 MiB, measured as JSON indented by two spaces, as the CLI writes `index.json` | The service when it builds the draft; the CLI again when it writes the file. |
| An archive | The `size` of its entry, at most 10 MiB | The CLI reads no more than the declared size and refuses another length. |
| The `POST` body and answer | 1 KiB and 2 MiB | The service; the CLI stops reading at the cap. |
| An error body | The CLI reads at most 4 KiB. | The CLI. |

**What goes into a draft.** The service takes waiting yanks first, then adds, each oldest approval first, and stops
before either the 2 MiB or the 1 MiB would be passed; the rest waits for a later draft. If something waits and not even
the first change fits, the answer is `409 draft-too-large`, never `204`.

### Errors

An error has `Content-Type: application/json` and the body `{"error": "<code>"}`. The list is closed: the service sends
no other code. A client ignores other members of the body, and treats an unknown code or a body that is not this as an
unknown failure.

| Code | HTTP | Meaning |
| --- | --- | --- |
| `unauthorized` | 401 | The header is missing, not a bearer token, or the token is unknown or revoked. |
| `not-found` | 404 | Any other route or method, and an archive path that is not offered. |
| `bad-request` | 400 | The `POST` body is not a JSON object with an integer `serial` of 1 or more, or is over 1 KiB. |
| `not-ready` | 503 | The service has not read a verified index from the site yet, so it has no base for a draft. |
| `draft-too-large` | 409 | Something waits, but not even its first change fits the caps above. |
| `not-published-yet` | 409 | `POST published` named a serial that the site does not show yet. |
| `site-unreadable` | 502 | `POST published`: the service could not fetch `index.json` or `index.json.sig`. |
| `site-invalid` | 502 | It fetched them, and the signature, the index format or the serial rule refused them. |
| `server-error` | 500 | Anything else, such as a draft that fails the service's own `ParseDraft`. |

## `GET /api/publish/draft`

`200` with `Content-Type: application/json` and the draft, or `204` with no body when nothing approved is waiting. `204`
is "nothing to publish", not an error. The answer is a function of the service's records and the last site index it
verified, with no time of its own: the same state gives the same bytes.

```json
{
  "formatVersion": 1,
  "basedOnSerial": 41,
  "index": {
    "formatVersion": 1,
    "repository": {"name": "Example plugins", "homepage": "https://plugins.example.com/"},
    "serial": 42,
    "generatedAt": "2026-11-20T08:20:00Z",
    "expiresAt": "2027-05-19T08:20:00Z",
    "revokedKeys": [],
    "plugins": [
      {
        "name": "clock-widget",
        "author": {"id": "ann-example", "name": "Ann Example"},
        "source": "https://example.com/ann/clock-widget",
        "license": "MIT",
        "versions": [
          {
            "version": "1.0.0",
            "mndw": "0.8",
            "publishedAt": "2026-11-02T09:00:00Z",
            "sourceCommit": "a1b2c3d4e5f60718293a4b5c6d7e8f9001122334",
            "manifest": {"manifestVersion": 1, "name": "clock-widget", "version": "1.0.0", "type": "widget",
                         "label": "Clock", "entry": "index.js"},
            "texts": {"en": {"label": "Clock"}, "ru": {"label": "Часы"}},
            "archives": {"any": {"path": "archives/clock-widget/1.0.0/clock-widget-1.0.0-any.zip",
                                 "size": 1010, "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}
          },
          {
            "version": "1.1.0",
            "mndw": "0.8",
            "publishedAt": null,
            "sourceCommit": "d4e5f60718293a4b5c6d7e8f9001122334455667",
            "manifest": {"manifestVersion": 1, "name": "clock-widget", "version": "1.1.0", "type": "widget",
                         "label": "Clock", "entry": "index.js"},
            "texts": {"en": {"label": "Clock"}, "ru": {"label": "Часы"}},
            "archives": {"any": {"path": "archives/clock-widget/1.1.0/clock-widget-1.1.0-any.zip",
                                 "size": 1020, "sha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"}}
          }
        ]
      }
    ]
  },
  "changes": [
    {
      "kind": "add",
      "plugin": "clock-widget",
      "version": "1.1.0",
      "submission": 17,
      "approvedBy": {"id": "dana-admin", "name": "Dana Admin"},
      "approvedAt": "2026-11-25T10:00:00Z"
    }
  ]
}
```

| Field | Contract |
| --- | --- |
| `formatVersion` | The number `1`. |
| `basedOnSerial` | Integer of 1 or more: the serial of the published index that `index` changes. There is no draft for an empty site; the first index is made by `mndw repo publish --add`. |
| `index` | An index object by the index rules, with `serial` equal to `basedOnSerial + 1`. |
| `changes` | At least one change. |

**The index in a draft is the base plus the listed changes, and nothing else.** What no change names stays as the base
had it: the top-level members, every untouched plugin, and every version in a touched plugin, down to the unknown fields
(so a service built on an older module does not drop what a newer mndw added; it copies untouched plugins as raw JSON,
not through its own types). `generatedAt` and `expiresAt` are the base's, placeholders: the CLI sets both when it signs.
Order of plugins and versions is not significant; the CLI sorts what it writes. The draft never removes a version;
pruning by `keepPerLevel` is the CLI's, after it takes the draft.

### Pending versions

A version that an `add` publishes has `"publishedAt": null` in the draft's index. `null` is valid only there:

- A version with `null` is named by exactly one `add`, and an `add` names only such a version.
- A `yank` names a version that is already published, with its real `publishedAt`; a yank of a pending version is invalid.
- When the CLI signs, it replaces each `null` with the time it writes into `generatedAt`. A signed index never has
  `null`; `ParseIndex` and `validateRepositoryIndex` still refuse it.

### Changes

`changes` is sorted by `plugin` and then `version`, both compared as plain strings byte by byte (`1.10.0` comes before
`1.2.0`: the order is for a stable display, not a version order). **A version is named by at most one change**, so the
order is strictly increasing. One plugin may appear in several changes of either kind. The `kind` is `add` or `yank`.

Both kinds have `kind`, `plugin` (the plugin name rule), `version` (the SemVer rule), `approvedBy` and `approvedAt`.
`approvedBy` and `requestedBy` are `{"id", "name"}`: `id` by the author id rule (`^[a-z0-9][a-z0-9-]*$`), `name`
non-empty. Fields of the other kind are unknown fields.

| Kind | Fields | Meaning |
| --- | --- | --- |
| `add` | `submission`: integer from 1 to 9007199254740991, the service's id of the submission | The version is new; the plugin may be new too. |
| `yank` | `reason`: 1 to 500 characters on one line (no CR, LF, U+2028, U+2029), as `mndw repo publish --yank` requires; `security`: boolean, `false` written out; `requestedBy`: who asked | The version is withdrawn. The index shows it with `"yanked": {"reason", "security"}`, equal to these two. |

## `GET /api/publish/archives/<path>`

`<path>` is the `path` of an archive record in the draft, as written (its characters need no escaping). `200`,
`Content-Type: application/zip`, `Content-Length` set to the exact length, no `Content-Encoding`, the archive bytes. The
bytes under one path never change. `404 not-found` for every other path: one not in the draft, one that is in the base
too (already on the site), one that breaks the archive path rule, and one that was in an earlier draft and is not in this
one.

The client refuses a response without `Content-Length`, or with one different from the `size` of the entry that names
the path; reads exactly that many bytes; and checks the SHA-256 against the entry. **When an archive gives
`404`**, the CLI refuses the whole publication ("the draft has changed, run the command again"), signs nothing and has
written nothing, because it downloads every archive before it writes a file. The usual cause is a version that the
service withdrew after it built the draft.

## `POST /api/publish/published`

Sent after the owner has pushed the signed index, or alone with `--mark-published N`. The request has
`Content-Type: application/json` and the body `{"serial": N}` (integer of 1 or more; unknown members ignored). The service
fetches `index.json` and `index.json.sig` from the site, verifies them with the repository's public keys, and checks that
the site's serial is at least `N`. **The verified index becomes the service's base, even when nothing is marked**; the
service does the same by itself every 15 minutes, so a refresh and a manual publication also reach it. Then it settles
its waiting changes (next section).

- `200 {"marked": [{"kind": "add" | "yank", "plugin": "...", "version": "..."}]}`: what **this call** settled as done,
  sorted like `changes`. A repeat finds nothing new and answers `{"marked": []}`; so does a first call that came after
  the 15-minute check.
- `409 not-published-yet`: the site's serial is below `N`. The push may not have reached the site; wait and repeat.
- `502 site-unreadable`, `502 site-invalid`: see the table.

### What happens to a waiting change

After every verified index (whatever called for it), the **service** compares each waiting change with the index. This
covers the cases where the owner publishes by hand, the CLI leaves a version out, or pruning removes one:

| Waiting | The verified index | Result |
| --- | --- | --- |
| `add` | lists the version with the same SHA-256 values for its archives | **Done**: marked, the author is told. This holds whatever state the submission is in, so an approval withdrawn after the CLI fetched the draft is still marked: the version is public. |
| `add` | lists the version with other archives, or lists a version of the same plugin and mndw level that is equal or higher | **Dropped**: the change leaves the queue and the administrator is told. This covers the owner publishing the same or a higher version by hand, and the version that the CLI left out (below). |
| `add` | lists neither | Waits. |
| `yank` | lists the version with `yanked`, or no longer lists the version | **Done**. |
| `yank` | lists the version without `yanked` | Waits. |

The **CLI** leaves out of the signed index each new version of a draft that `keepPerLevel` would prune at once because a
newer version of the same plugin and level is in the same run, and prints "not published: a newer version is in the same
run". (The refusal of `--add` stays: there the owner can change the input.) The CLI refuses a new version that is not
higher than the latest version of **the same mndw level** already published (a 0.7 patch beside a 0.8 version is fine).
If the CLI refuses a change for any other reason, the administrator withdraws it in the service and the owner runs again.

## Who checks what

**1. The draft alone** (`ParseDraft`, and the CLI's reader before it trusts anything), in this order, and the first
refusal is the one reported:

1. the cap, and one JSON object with nothing after it (path `""`);
2. `formatVersion`; then `basedOnSerial` (1 or more), then `index` (the index rules, `formatVersion` 1, `null`
   `publishedAt` allowed; paths `index.…`), then `index.serial` equal to `basedOnSerial + 1`;
3. `changes` is a non-empty list; then each change's shape in list order (inside one change: `kind`, `plugin`, `version`,
   `approvedBy`, `approvedAt`, then the fields of its kind in the order of the tables above; an unknown or missing kind,
   or a change that is not an object, is `changes.N.kind`);
4. each change against the index, in list order: first its place in the order (a version named twice, or out of order,
   is `changes.N`), then that its version is in the index (`.plugin` if the plugin is not there, `.version` if only the
   version is not), then its kind's rule: an `add` names a version with `publishedAt: null` and no `yanked` (else
   `.version`); a `yank` names a version with a real `publishedAt` and a `yanked` equal to its `reason` and `security`
   (`.version`, `.reason`, `.security`);
5. last, every version with `publishedAt: null` that no `add` names (path of that version's `publishedAt` in `index`).

The string rule for `reason` is here because the change is new by definition. The rules for `source`, `author.name` and
`license` are not: the draft alone cannot tell a new or changed value from one that the base already holds in an older,
looser form, and refusing an honest draft for an old value would block the queue. They are group 2.

**2. The draft and the base** (the CLI, `publish-diff.ts`; the Go package has no such check and the service needs none,
because it builds the draft from the base). The base is the published `index.json` **in the owner's site folder** (what
`mndw repo publish` reads), with its signature verified. The folder must equal the remote before a run, as for a manual
publication. It is never taken from the service. Refuse unless:

- `basedOnSerial` equals the folder's serial. If it is **lower** (the folder is ahead: the push failed, or `--mark-published`
  was forgotten): push the folder, then run `--mark-published <serial>`. If it is **higher** (the folder is behind):
  `git pull`. If a push is refused because someone else published: drop the local publication, pull, run again.
- Top-level members of the base and of the draft's index are equal, except `serial`, `generatedAt`, `expiresAt` and
  `plugins`, and the CLI knows every field (see "Unknown fields").
- Every plugin of the base is in the draft; one that no change names equals the base's. A plugin that the base lacks has at
  least one version, and all of its versions are named by `add`s.
- For a plugin with changes: `author.id` equals the base's; every version of the base is there and equal, except a version
  named by a `yank` gains `yanked` (the base's version must not be yanked already); the versions the base lacks are exactly
  those named by `add`s, and an `add` does not name one the base has.
- A **new** plugin, or a changed `source`, `author.name` or `license`: `source` is a clean `https` URL (no user info, query
  or fragment, as `mndw-repo.json` requires); `author.name` and `license` are 1 to 100 characters on one line, with no
  control and no bidirectional-control characters (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069). The signed
  text is what devices and pages show, so cleaning only what is printed is not enough.
- The rules that `mndw repo publish` has for new versions apply to the result.

The author name can differ between plugins of one author until each plugin's next change, because an untouched plugin
must equal the base.

**3. The draft and the archives** (the CLI): each new version's archives are downloaded; size and SHA-256 equal the
entry; every field of the entry that the archives determine (manifest, `mndw` level, `texts`, archive records) equals what
the CLI recomputes with its own entry code, and a difference is refused. `sourceCommit` cannot be recomputed and is taken
from the draft. The CLI prints, before it signs: for each change its kind, plugin and version, `approvedBy` and
`approvedAt`, and `submission` for an add or `reason`, the `security` flag and `requestedBy` for a yank; for a **new
plugin** the words "new plugin" with author id and name, source and license; for a changed plugin field the old and the
new value; for a version left out, why. Strings are printed with control characters replaced.

**4. Claims.** `approvedBy`, `requestedBy`, `approvedAt`, `submission` and `sourceCommit` are the service's claims. The CLI
cannot check them, and a taken-over service could swap the archive of a new version and still look normal. The owner's
protection is to recognize the approvals they are shown, not to trust the list.

## One publication, in order

1. Make the site folder equal to the remote; the CLI verifies it. It is the base.
2. `GET /api/publish/draft`. `204`: stop. Otherwise read it (group 1) and run the base checks (group 2).
3. `GET` each archive that the draft's index has and the base lacks, and check it (group 3). Any failure stops here with
   nothing written.
4. Print the change list. Sign, write the site folder, print the git commands; each `null` becomes the signing time. The
   owner commits and pushes.
5. `POST /api/publish/published` with the new serial (`--mark-published`); a `409` means "not on the site yet".

A draft is a snapshot: the CLI never edits it and the service never stores it. A change approved after the CLI fetched the
draft is not in the signed index and waits for the next one. A change withdrawn after the CLI fetched its archives is
published anyway, and the service marks it done (table above); the way to stop such a version is a yank next time.

## Fixture map

`fixtures/draft/` is copied by `pnpm generate-contracts` to `tooling/cli/fixtures/repository/draft` and to
`daemon/contracts-go/repository/drafttest/corpus`, and nowhere else.

- `base.json`: the published index (serial 41) that every file in `valid/` is a draft for. It has unknown members (at the
  top, in a plugin, in a version, a third text locale) which the valid drafts keep. These files test `ParseDraft` and
  that the service's builder keeps fields; today's CLI refuses unknown index fields, so they are not a CLI run.
- `valid/*.json`: accepted drafts, one purpose each. `invalid/*.json`: one defect each; `expected.json` gives the path
  that `InvalidDraftPath` reports (`""` for the document). `unsupported/*.json`: other formats; `expected.json` gives the
  `formatVersion`. The drafts in `invalid/` use a smaller index so that the defect stands out.
- Nothing here covers groups 2 and 3: the CLI's tests build base-and-draft pairs of their own.

A change to the corpus or to this file changes `ParseDraft` and the CLI's reader together, in the same commit. A change
that is not backward compatible is format 2.
