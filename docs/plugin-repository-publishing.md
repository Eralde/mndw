# Publishing a plugin repository

This runbook covers the signed static plugin repository served at `https://mndw-plugins.eralde.dev/`.
It is for the maintainer who holds the signing keys. `mndw` ships with that address and its public keys compiled
in, so devices use it by default; users normally never need this page.

A repository is a folder of static files: `index.json`, `index.json.sig`, archives under
`archives/<name>/<version>/<name>-<version>-<target>.zip`, and generated HTML pages. Devices read only those files.
The wire contract is in [`contracts/repository/api.md`](../contracts/repository/api.md).

## Build usign

`mndw repo` implements the usign Ed25519 key and signature format in Node and does not call an external binary.
Build `usign` once to inspect key fingerprints and signatures by hand:

```sh
git clone https://github.com/openwrt/usign
cmake -S usign -B usign/build -DUSE_LIBUBOX=OFF
cmake --build usign/build
cp usign/build/usign ~/.local/bin/usign
```

`usign -F -p ~/mndw-keys/K1.pub` prints the same 16-hex key id that `mndw repo keygen` printed.

## Site

Host the site folder as static files over HTTPS. For the first publication, use the public GitHub repository
`Eralde/mndw-plugins` with GitHub Pages from the main branch root:

- a `CNAME` file containing `mndw-plugins.eralde.dev`;
- a DNS `CNAME` record for `mndw-plugins` pointing to `<account>.github.io`;
- **Enforce HTTPS** turned on;
- an empty `.nojekyll` file.

Keep `mndw-repo.json` in the site clone beside the files `mndw repo publish` writes. Never put a key file or a
passphrase in the site clone, in Git, in chat or in an issue. After a publication the site folder contains:

```text
mndw-repo.json
index.json
index.json.sig
archives/<name>/<version>/<name>-<version>-<target>.zip
index.html
plugins/<name>/index.html
authors/<id>/index.html
ru/index.html
ru/plugins/<name>/index.html
ru/authors/<id>/index.html
```

The English pages are at the root and the Russian pages under `ru/`; each page has a language switch. The pages
show the author, versions, dates, source links, capabilities and any yanked notices from the signed index.

## Keys

Create one keys folder outside every Git working tree, readable only by its owner, and make the two key pairs
there:

```sh
mkdir -p ~/mndw-keys
chmod 700 ~/mndw-keys
npx mndw repo keygen --key-file ~/mndw-keys/K1.json --public-key-file ~/mndw-keys/K1.pub
npx mndw repo keygen --key-file ~/mndw-keys/K2.json --public-key-file ~/mndw-keys/K2.pub
```

The folder must not be inside the site clone, the examples checkout or any other Git working tree. Use the
explicit paths in every keygen, publish, refresh and verify command; never pass a relative key path, and keep
offline copies of the key files outside Git too.

`mndw repo keygen` prompts for a passphrase twice on a terminal without echoing it. It writes the encrypted secret
key file with mode `0600` and the plain usign public key file with mode `0644`, and refuses to overwrite either
file. `K1.json`/`K2.json` are JSON (`format: "mndw-repo-secret-key"`, `version: 1`, scrypt `N` 131072, `r` 8,
`p` 1, AES-256-GCM) around the usign secret key; the passphrase is not stored. A wrong passphrase or an altered key
file fails with `Unable to decrypt repository key file; check passphrase or file integrity`.
`MNDW_REPO_PASSPHRASE` supplies the passphrase without a prompt for automation with test keys; never set it to
K1's or K2's passphrase.

Use a strong, different passphrase for each key. Keep each passphrase in a password manager or sealed on paper,
stored apart from its key file copies; keep K2's passphrase with the same care as K2's file.

Store the keys like this:

- **K1** is the working signing key. Keep `~/mndw-keys/K1.json` on the owner's machine, protected by its
  passphrase, plus one offline copy. Use it for `mndw repo publish`. Never put `K1.json` or its passphrase in the
  site folder, Git, chat, issue trackers or documentation.
- **K2** is the spare key. Keep `K2.json` offline in two separate places; routine publication does not need it.
- Both `.pub` files are public. The release carries the address `https://mndw-plugins.eralde.dev/` and both public
  keys in `daemon/contracts-go/repository/defaults.go`, so devices use the repository by default.
- Never publish a secret key, even encrypted. The key id is 16 lowercase hex characters;
  `usign -F -p ~/mndw-keys/K1.pub` prints the same value.

`mndw repo keygen` prints a `Key part: #ed25519:<base64 public key>` line, or a ready
`Device setting: <address>#ed25519:<base64 public key>` line when given `--url <address>`. The official keys are
compiled into mndw, so this output is for a staging or other repository; the address must be an `http` or `https`
base address ending in `/`. Append the key part after the repository's own address to form the device setting, or
paste only the `.pub` contents or key line into the **Public key** field and enter the address separately. The
address in a device line wins over the **Repository address** field in the dashboard.

## What the device checks

The daemon fetches `index.json` (at most 1 MiB) and `index.json.sig` (at most 4 KiB), with `If-None-Match` after a
successful fetch so an unchanged index costs a `304` and no flash write. It verifies the usign Ed25519 signature over
the exact index bytes with a configured public key that is not revoked, parses the format-1 index, and rejects a lower
`serial` than it has seen for the key (`older-than-seen`) or the same serial with different bytes (`invalid`). The
verified copy stays under `/opt/var/lib/mndw/repository/` (`index.json`, `index.json.sig`, `meta.json`); the files are
written only when the index or the serial/revocation memory changes. No background timer contacts the repository: a
check runs when **Settings → Plugins** is first opened after the page loads, when the user presses **Check now** in the
**Add plugin** dialog, or when the repository setting is saved.

When installing, the daemon downloads only the offered version's archive for the device target (at most the
declared size and 10 MiB, timeout 120 s), checks its size and SHA-256, checks `manifest.json` has the requested name
and version and matches the manifest in the index, then passes it through the same install and approval path as a ZIP
from a file. A new plugin, with or without a backend, and every update wait for approval; a click on **Install** is
not that approval. Install failures use these codes:
`REPOSITORY_NOT_CONFIGURED`, `REPOSITORY_UNAVAILABLE`, `REPOSITORY_VERSION_NOT_FOUND`,
`REPOSITORY_INCOMPATIBLE`, `REPOSITORY_DOWNLOAD_FAILED`, `REPOSITORY_ARCHIVE_MISMATCH`. The host messages for each,
and the catalog state messages, are listed in
[Catalog states](plugin-author/install.md#catalog-states) and
[Catalog install errors](plugin-author/install.md#catalog-install-errors).

The refresh status values are `never`, `ok`, `not-configured`, `unreachable`, `tls-roots-missing`, `clock-not-set`,
`bad-signature`, `invalid`, `unsupported-format` and `older-than-seen`, with `stale`, `checkedAt` and `expiresAt`
fields. `POST /api/mgmt/repository/refresh` always answers HTTP 200 with this status; a failed check keeps the
stored copy. `stale` is set only when the device clock is 1 January 2026 or later and `expiresAt` has passed. A
successful check on a device whose clock is earlier than 1 January 2026 reports `clock-not-set` (the device clock
has not been set) and the expiry warning is skipped. The daemon's refresh deadline is 20 seconds and the host
allows 30 seconds.

The daemon settings are `--repository-url` / `MNDW_REPOSITORY_URL`,
`--repository-keys` / `MNDW_REPOSITORY_KEYS` (comma-separated usign public keys; empty items, invalid keys and
duplicate key ids are refused), and `--repository-ca-file` / `MNDW_REPOSITORY_CA_FILE` (default
`/opt/etc/ssl/certs/ca-certificates.crt`). The IPK depends on `ca-bundle` for the roots file. A missing or
unreadable roots file gives `tls-roots-missing` for an HTTPS repository; an `http` repository needs no roots. The
dashboard **Repository** setting saves a custom `http` or `https` address ending in `/` and an optional single
public key; leaving the key empty uses the compiled default keys (for a mirror of the main repository), and
**Back to default** restores the compiled default.

## `mndw-repo.json`

The site clone holds `mndw-repo.json`; it holds public metadata and is not a credential.

| Field | Meaning |
| --- | --- |
| `name` | Repository display name, non-empty. |
| `homepage` | Clean `http` or `https` URL used by the generated pages. |
| `keepPerLevel` | Optional positive integer, default `1`: newest versions kept per plugin for each `mndw` level. |
| `plugins` | Object keyed by plugin name (`^[a-z0-9][a-z0-9-]*$`). Each value has `author` (`{id, name}` with `id` matching the same pattern and non-empty `name`), `source` (a clean `https` URL) and `license` (non-empty). |

For the first publication of the five examples:

```json
{
  "name": "mndw plugins",
  "homepage": "https://mndw-plugins.eralde.dev/",
  "keepPerLevel": 1,
  "plugins": {
    "device-backup": {
      "author": {"id": "a-mndw-team", "name": "mndw team"},
      "source": "https://github.com/Eralde/mndw-examples",
      "license": "MIT"
    },
    "device-traffic-widget": {
      "author": {"id": "a-mndw-team", "name": "mndw team"},
      "source": "https://github.com/Eralde/mndw-examples",
      "license": "MIT"
    },
    "iperf-widget": {
      "author": {"id": "a-mndw-team", "name": "mndw team"},
      "source": "https://github.com/Eralde/mndw-examples",
      "license": "MIT"
    },
    "ping-widget": {
      "author": {"id": "a-mndw-team", "name": "mndw team"},
      "source": "https://github.com/Eralde/mndw-examples",
      "license": "MIT"
    },
    "smart-page": {
      "author": {"id": "a-mndw-team", "name": "mndw team"},
      "source": "https://github.com/Eralde/mndw-examples",
      "license": "MIT"
    }
  }
}
```

Every added plugin needs an entry. `mndw repo publish` reads the config on every run; changes to `source`, `author`
name or `license` are printed in the change list. Do not edit `index.json` or `index.json.sig` by hand: the next
publish verifies them and the device checks the signature.

## First publication

Prerequisites:

1. The release with plugin repository support is published: `@mndw/cli` has the `mndw repo` commands, the IPK
   carries the daemon routes and `ca-bundle` dependency, and the release has the compiled default address and K1/K2
   public keys (`daemon/contracts-go/repository/defaults.go`). The compiled default address is
   `https://mndw-plugins.eralde.dev/`, so devices use it by default.
2. The site repository `Eralde/mndw-plugins`, `CNAME`/DNS and HTTPS setup are in place (see [Site](#site)); the
   site is a local clone of that repository.
3. Both key pairs exist and the public keys are compiled into the release; `K1.json` and `K1.pub` are available on
   the signing machine (see [Keys](#keys)).

Prepare the example archives:

1. In the `mndw-examples` checkout, bump the mndw dependency to that release, install and rebuild the archives:

   ```sh
   pnpm install
   pnpm archives
   git rev-parse HEAD
   ```

   Note the printed commit id (40 or 64 lowercase hex characters). Expect five plugins; `device-traffic-widget` is
   frontend-only, so its archives fold into one `any` entry, while the four backend plugins produce one archive per
   target (13 archive records in the index: 4 x 3 plus 1 `any`).
2. In the site clone, create `mndw-repo.json` from the example above and commit nothing yet.

Publish the first signed index:

1. In the site clone, run `git pull` first so the serial is counted from the live index. Then, from any folder
   with `@mndw/cli` available, run with explicit key paths:

   ```sh
   npx mndw repo publish --site <site-clone> --key ~/mndw-keys/K1.json --public-key ~/mndw-keys/K1.pub --add <mndw-examples>/archives --source-commit <commit-id>
   ```

   The command verifies the folder has no published index yet, prints `Warning: this is the first publication; no
   signed starting index exists.` on standard error, then prints the change list: the five added plugins, their
   authors, sources, commits, capabilities and archive sizes/SHA-256 values. Check the list, answer `y` to
   `Publish serial 1? [y/N]`, and enter the K1 passphrase without echo. Any other answer prints `Canceled; no
   repository files were written.` and exits 1 without writing anything.
2. The command writes serial 1 with `generatedAt` now and `expiresAt` 180 days later, the archives, the English and
   Russian pages, `index.json.sig` and `index.json` (index last, through temporary files and renames). It then
   prints `Wrote repository serial 1. Review and run:` followed by `git diff --stat`, `git add -A`, `git commit`
   and `git push` commands. It never commits or pushes by itself.

Verify and deploy:

1. Verify the local folder with the K1 public key:

   ```sh
   npx mndw repo verify <site-clone> --key ~/mndw-keys/K1.pub
   ```

   The command checks the signature, the index schema, that K1 is not revoked, and every listed archive's presence,
   size and SHA-256. It prints `Verified mndw plugins: key <K1 key id>, 5 plugins, 5 versions, 13 archives` for the
   five examples.
2. Review `git diff --stat`. Run `git status` and check that it lists only repository files (`mndw-repo.json`,
   `index.json`, `index.json.sig`, `archives/`, and the generated pages), with no key file, then run the printed
   commands (or `cd <site-clone>` and run them):

   ```sh
   git status
   git add -A
   git commit -m "Publish plugin repository serial 1"
   git push
   ```

   Wait for GitHub Pages to deploy the push.
3. Verify the live site from the owner's machine:

   ```sh
   npx mndw repo verify https://mndw-plugins.eralde.dev/ --key ~/mndw-keys/K1.pub
   ```

   Open `https://mndw-plugins.eralde.dev/` in a browser and check a plugin page; the pages are generated from the
   same signed index the devices read.
4. On one device with the release, open **Settings → Plugins**, press **Add plugin** and install a plugin from the
   catalog. The catalog should list the five plugins; installing a plugin (`device-traffic-widget`, frontend-only;
   `ping-widget`, with a backend) opens the approval dialog and waits for **Approve**; after it, the plugin appears in
   the list, and its details show the **From repository** tag.

## Refresh before `expiresAt`

Every publication (`--add` or `--refresh`) sets `expiresAt` to `generatedAt` + 180 days. Past `expiresAt`, a device
whose clock is set still shows the stored catalog with the warning **The stored catalog is out of date. It was
valid until {date}.**, and `mndw repo verify` prints `Warning: repository index expired at <time>` to standard
error but exits 0. Before expiry, run `git pull` in the site clone so the serial is counted from the live index,
then refresh with explicit key paths:

```sh
npx mndw repo publish --site <site-clone> --key ~/mndw-keys/K1.json --public-key ~/mndw-keys/K1.pub --refresh
```

After every publication, including each refresh, set the next reminder for about 30 days before the new
`expiresAt` (150 days after that publication).

`--refresh` requires the existing published index and cannot be combined with `--add`. It keeps the published
plugins, versions and archives (unless `keepPerLevel` prunes some), preserves each retained version's
`publishedAt`, applies the current `mndw-repo.json` metadata and pruning, increments `serial`, sets `generatedAt`
to now and `expiresAt` to now + 180 days, rebuilds the pages, and asks `Publish serial <N>? [y/N]` and for the
passphrase as usual. With no content changes the change list says `No plugin content changes`. Verify the local
folder and live site as for the first publication, then check `git status`, commit and push the updated files. A
device accepts the higher serial and renews its stored copy.

## Key rotation

The device side and the index format already support several trusted keys and revocation: `DefaultKeys` (and the
comma-separated `--repository-keys` / `MNDW_REPOSITORY_KEYS`) can hold several public keys, the index has a required
`revokedKeys` list, and the daemon refuses a revoked key id while remembering revocations from validly signed
indexes. However this release has no supported rotation procedure through the CLI:

- `mndw repo publish` verifies the existing `index.json.sig` with the single public key given as `--public-key` and
  signs with the matching `--key`; a K2 key pair cannot verify a published index signed by K1 (the signature key id
  is not the K2 key id), so it is refused.
- It carries `revokedKeys` forward unchanged and has no option to add a key id to it; `mndw-repo.json` has no
  revocation field.

Use K1 for every publication and keep K2 sealed as the spare public key compiled into devices. Do not replace the
site's signing key or hand-edit `index.json`/`index.json.sig` with this release. If K1 is lost or compromised, stop
publishing and wait for a rotation-capable CLI change.

## Device check

Before relying on the first publication, check one device of each architecture (`aarch64`, `mips`, `mipsel`) with the
release IPK; confirm `ca-bundle` is installed with the package. Serve a staging repository from a development machine
on the LAN over `http://`, signed with a test key from `npx mndw repo keygen --url http://<dev-host>:<port>/`,
and set it through **Settings → Plugins → Add plugin → Repository** with the printed device line. Then check:

1. The catalog loads; **Check now** checks again and can be served a `304`.
2. Installing `device-traffic-widget` (frontend-only, `any`) answers 202 and shows the review dialog; the plugin is
   not served and the row says **Awaiting approval** until you press **Approve**; then the plugin runs and its
   details show **From repository**.
3. Installing `ping-widget` shows the review dialog; **Approve** lets it run.
4. Publishing a higher `ping-widget` version makes the list offer **Update** on its row and the catalog offer
   **Update to {version}**; the update dialog keeps the old version running until you press **Approve update** (or
   **Update** when no approval is needed).
5. Serving an altered archive fails with **The downloaded plugin does not match the signed catalog, so it was not
   installed.** (`REPOSITORY_ARCHIVE_MISMATCH`).
6. Putting back an older signed index reports `older-than-seen` and keeps the stored catalog.
7. Serving an index signed with a different key reports `bad-signature`.
8. Disconnecting WAN reports `unreachable`; the stored copy and its date stay visible.
9. Deleting `device-backup` leaves `ca-bundle` installed.

After the site is live with the compiled HTTPS address, verify the default address on a device too; a successful
check proves the roots loaded from `/opt/etc/ssl/certs/ca-certificates.crt`. Record the refresh duration on a mips
device against the daemon's 20-second deadline (the host waits 30 seconds).
