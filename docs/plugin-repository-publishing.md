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
- **K2** is the spare key. Keep `K2.json` offline in two separate places; routine publication does not need it. If K1
  is lost or may be in other hands, K2 takes over: see [Lost or leaked key, and key
  rotation](#lost-or-leaked-key-and-key-rotation).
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
`serial` than the highest it has seen for any of its keys (`older-than-seen`) or the same serial with different bytes
(`invalid`). It remembers every key id that a verified index revokes, and refuses that key from then on. The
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

## Lost or leaked key, and key rotation

mndw trusts two public keys, K1 and K2. They are compiled into every release in
`daemon/contracts-go/repository/defaults.go`. The site is signed by one of them. `mndw repo publish` can change the
signing key (`--previous-public-key`) and can revoke a key (`--revoke`), so a key problem never needs a hand edit of
`index.json`. The official keys have these ids. `usign -F -p ~/mndw-keys/K1.pub` and `mndw repo keygen` print the same
kind of value for any key:

| Key | Key id |
| --- | --- |
| K1 | `492137911bef0773` |
| K2 | `75f32a78a955dc6a` |

A key is **lost** when nobody else can have it: the disk died, or you forgot the passphrase. A key is **leaked** when
someone else may have the key file and the passphrase: a stolen laptop, a copy of the folder in Git or in chat, or a
taken GitHub account. If you are not sure, treat the key as leaked.

| What happened | Where to read |
| --- | --- |
| Nothing is wrong. You want K2 to sign from now on. | [Change the key as planned](#change-the-key-as-planned) |
| K1 is lost. | [K1 is lost](#k1-is-lost) |
| K1 may be leaked, or you are not sure. | [K1 is leaked](#k1-is-leaked) |
| K2, the spare key, is lost or leaked, and K1 is fine. | [K2 is lost or leaked](#k2-is-lost-or-leaked) |
| K1 and K2 are both lost or leaked. | [Both keys are gone](#both-keys-are-gone) |
| The repository is not the official one. | [Your own repository](#your-own-repository) |

### What a device does with keys

- A device accepts an index only when one of the keys of its mndw release signed it, that key is not revoked, and the
  `serial` is not lower than the highest `serial` that the device has seen for any of its keys (`older-than-seen`). The
  same `serial` with other bytes is `invalid`.
- `--revoke <keyId>` writes the id into `revokedKeys` of the new index. A device that accepts that index refuses the
  key from then on, also after a restart and for a higher `serial`. The CLI keeps every id of the published list, so a
  revocation cannot be undone: never use a revoked key again, and check the id that you type. An id of the right form
  that is wrong is accepted, revokes nothing useful, and stays in the list.
- A device remembers a revocation together with the key that signed it. The revocation counts only while that key is
  one of the keys of the device.
- A device that has not fetched the new index does not know the revocation. It trusts both keys until it does. There is
  no background check: a device fetches the index when **Settings → Plugins** is opened, when **Check now** is pressed,
  or when the repository setting is saved.
- Revoking a key does not remove a plugin that is installed.
- `mndw repo verify` takes one key and has no memory. `verify --key K1.pub` passes on any index that K1 signed, also one
  that a thief signed, and it says `Repository signature uses an unknown key` for an index that K2 signed. After the
  change, always verify with `K2.pub`.

### Change the key as planned

Use this when nothing is wrong. Without `--revoke`, K1 stays trusted on the devices until a release drops it.

1. In the site clone, take the live site, which is yours:

   ```sh
   git pull
   ```

2. Make the new spare key K3, and keep it offline in two places, as K2 is kept. The next release needs it.

   ```sh
   npx mndw repo keygen --key-file ~/mndw-keys/K3.json --public-key-file ~/mndw-keys/K3.pub
   ```

3. Sign the next index with K2. `--previous-public-key` is the key that signed the published index:

   ```sh
   npx mndw repo publish --site <site-clone> \
     --key ~/mndw-keys/K2.json --public-key ~/mndw-keys/K2.pub \
     --previous-public-key ~/mndw-keys/K1.pub --refresh
   ```

   Use `--add <folder> --source-commit <commit-id>` instead of `--refresh` to add plugins in the same run. Add
   `--revoke 492137911bef0773` when K1 must never sign again; it cannot be undone.
4. Read the change list before you answer `y`. It must have the line
   `~ signing key: 492137911bef0773 → 75f32a78a955dc6a`, and with `--revoke` also `! revoke key 492137911bef0773`.
   Enter the K2 passphrase.
5. Verify the folder with K2, not with K1:

   ```sh
   npx mndw repo verify <site-clone> --key ~/mndw-keys/K2.pub
   ```

6. Run the `git` commands that the publish command printed. Wait for GitHub Pages, then verify the live site:

   ```sh
   npx mndw repo verify https://mndw-plugins.eralde.dev/ --key ~/mndw-keys/K2.pub
   ```

7. From now on every publication and every `verify` uses K2 alone, with no `--previous-public-key`. K2 is the working
   key, and K3 is the offline spare.
8. In a later mndw release, drop K1: set `DefaultKeys` in `daemon/contracts-go/repository/defaults.go` to K2 and K3,
   and change the keys and ids in `defaults_test.go` next to it. Publish the K2 index **before** that release: a device
   that has no K1 cannot read an index that K1 signed. See [Plugins installed under K1](#plugins-installed-under-k1).

### K1 is lost

Nobody else can use K1, so the live site is yours and `git pull` is right. `--revoke` is safe here and recommended,
because K1 will not be used again.

1. Take the live site:

   ```sh
   git pull
   ```

2. Make the new spare key K3, and keep it offline in two places:

   ```sh
   npx mndw repo keygen --key-file ~/mndw-keys/K3.json --public-key-file ~/mndw-keys/K3.pub
   ```

3. Sign the next index with K2 and revoke K1. The command needs `K1.pub`, the public file. It does not need the secret
   key. If `K1.pub` is lost too, write the first key of `DefaultKeys` (the line that starts with `RWR`) into a file and
   use that file.

   ```sh
   npx mndw repo publish --site <site-clone> \
     --key ~/mndw-keys/K2.json --public-key ~/mndw-keys/K2.pub \
     --previous-public-key ~/mndw-keys/K1.pub --revoke 492137911bef0773 --refresh
   ```

4. The change list must have both lines, with the same old id:
   `~ signing key: 492137911bef0773 → 75f32a78a955dc6a` and `! revoke key 492137911bef0773`. Answer `y`.
5. Verify with K2 (`npx mndw repo verify <site-clone> --key ~/mndw-keys/K2.pub`), run the `git` commands, and verify the
   live site with `--key ~/mndw-keys/K2.pub`, as in step 6 of the planned change.
6. Ship the release with K2 and K3 soon (step 8 of the planned change). Until then there is no spare key.

Devices that have K1 and K2 go on without any other action.

### K1 is leaked

Someone else can sign an index that every device accepts, and can change the site. The order below matters: take back
the site first, and start from your own last commit.

1. Take back the site. Change the GitHub password, revoke the tokens, and check the deploy keys, the collaborators and
   the DNS records. Work on a clean machine: the old one may be read by the thief. Bring K2 from its offline copy.
2. **Do not start from the live site, and do not run `git pull`.** `mndw repo publish` believes everything in the index
   that the previous key signed, and lists only the changes against it. A version that the thief altered would be
   carried over, signed with K2, and not shown in the list. Find the last commit that you made yourself, and start a
   branch there:

   ```sh
   git fetch origin
   git log --oneline origin/master
   git switch -c recovery <your-last-commit>
   ```

3. Verify that commit with K1. This also checks every archive against the index:

   ```sh
   npx mndw repo verify <site-clone> --key ~/mndw-keys/K1.pub
   ```

4. Read the `serial` of the live index and call it N. Treat the file as untrusted: take this one number and nothing
   else. If N is higher than the `serial` of your commit, the thief has published, and devices may have seen N.

   ```sh
   curl -s https://mndw-plugins.eralde.dev/index.json | grep '"serial"'
   ```

   Look also for version numbers that are in the live index and not in your commit. Do not use these numbers for your
   own releases: a device may hold the thief's archive under one of them.
5. Make the new spare key K3 (the command is in step 2 of the planned change).
6. Sign the next index with K2 and revoke K1:

   ```sh
   npx mndw repo publish --site <site-clone> \
     --key ~/mndw-keys/K2.json --public-key ~/mndw-keys/K2.pub \
     --previous-public-key ~/mndw-keys/K1.pub --revoke 492137911bef0773 --refresh
   ```

7. Before you answer `y`, check two things. The list must have both lines with the **same** old id:
   `~ signing key: 492137911bef0773 → 75f32a78a955dc6a` and `! revoke key 492137911bef0773`. A mistyped id cannot be
   taken out of the list later. The `serial` in `Publish serial <n>?` should be higher than N: a device that has seen N
   refuses a lower `serial`, and N itself with other bytes.
8. If the `serial` is not higher than N, answer `y` anyway and run this again, with K2 alone, until it is. Each run
   raises the `serial` by one and asks for the passphrase:

   ```sh
   npx mndw repo publish --site <site-clone> \
     --key ~/mndw-keys/K2.json --public-key ~/mndw-keys/K2.pub --refresh
   ```

   If N is too high for this to be sensible, go on: step 11 is then the only repair for the devices that saw N.
9. Verify with K2 only. Never verify with K1 again: it passes on the thief's index.

   ```sh
   npx mndw repo verify <site-clone> --key ~/mndw-keys/K2.pub
   ```

10. Run the `git` commands that the publish command printed, but push the branch over `master`. The push removes the
    thief's commits, so it needs `--force`. Wait for GitHub Pages, then verify the live site:

    ```sh
    git add -A
    git commit -m "Publish plugin repository serial <n>"
    git push --force origin recovery:master
    npx mndw repo verify https://mndw-plugins.eralde.dev/ --key ~/mndw-keys/K2.pub
    ```

11. **At once, ship a mndw release with K2 and K3** (step 8 of the planned change). Publish the K2 index first: a device
    without K1 cannot read an index that K1 signed. The release is part of the repair, not a later step:
    - It protects new installs, and devices that have not fetched the revocation. Until a device runs it, the device
      trusts K1.
    - It is the only repair for a device that the thief locked out. There are two ways to do it, and both need the
      device to fetch the thief's index before yours. The thief can publish a K1 index with a very high `serial`: the
      device then answers `older-than-seen` to your index. Or the thief can publish a K1 index that revokes K2: the
      device then answers `bad-signature` to your index, because the first revocation that a device sees wins. A
      release without K1 ignores the `serial` memory of K1 and every revocation that K1 made, so the device accepts
      your K2 index at its normal `serial`.
12. Tell the users what to do: see [What users do after a leak](#what-users-do-after-a-leak).

### K2 is lost or leaked

K2 is not used for routine work, so nothing breaks today.

- **K2 is lost.** Nobody else has it, so no revoke is needed. Make a new spare key K3 (the command is in step 2 of the
  planned change) and ship a release with K1 and K3 in `DefaultKeys`, as in step 8 of the planned change.
- **K2 is leaked.** A thief who has K2 can sign what K1 can. The thief can also publish an index that revokes K1, or one
  with a very high `serial`: the same lock-out cases as for a leaked K1, with the same repair. Revoke K2 with K1, from
  the live site, which is yours:

  ```sh
  npx mndw repo publish --site <site-clone> \
    --key ~/mndw-keys/K1.json --public-key ~/mndw-keys/K1.pub \
    --revoke 75f32a78a955dc6a --refresh
  ```

  The list must have the line `! revoke key 75f32a78a955dc6a`. Verify with `--key ~/mndw-keys/K1.pub`, push, and verify
  the live site. Then make K3 and ship a release with K1 and K3 at once.

### Both keys are gone

No command can help the devices that run an old release: they accept only K1 and K2. The way out is a new pair of keys
and a new release.

1. Make two new keys, K3 and K4, and keep them as in [Keys](#keys):

   ```sh
   npx mndw repo keygen --key-file ~/mndw-keys/K3.json --public-key-file ~/mndw-keys/K3.pub
   npx mndw repo keygen --key-file ~/mndw-keys/K4.json --public-key-file ~/mndw-keys/K4.pub
   ```

2. If the keys are **leaked**, take back the site as in step 1 of [K1 is leaked](#k1-is-leaked), and start from your
   own last commit as in step 2 there. If the site was changed, take it down until step 3 is pushed. A site that is down
   gives `unreachable`, and a device keeps its stored catalog.
3. Sign an index with K3. The old index is checked with the public file of the key that signed it, `K1.pub` here, which
   you still have (use `K2.pub` when K2 signed the last index):

   ```sh
   npx mndw repo publish --site <site-clone> \
     --key ~/mndw-keys/K3.json --public-key ~/mndw-keys/K3.pub \
     --previous-public-key ~/mndw-keys/K1.pub --refresh
   ```

   Verify with `--key ~/mndw-keys/K3.pub`, run the `git` commands, and verify the live site.
4. Ship a mndw release with K3 and K4 in `DefaultKeys`. Until a device runs this release, it answers `bad-signature` to
   the new index and keeps its stored catalog. If the keys are leaked, the thief can give a device anything that K1 or
   K2 signed, as long as the thief controls what the device downloads. Ask the users to update at once.

### What users do after a leak

1. Open **Settings → Plugins**, press **Add plugin**, and press **Check now** once. There is no background check. This
   fetches the new index and the revocation.
2. Update mndw to the release that carries the new keys. A device that answers `older-than-seen` or `bad-signature` to
   the check needs this release.
3. A plugin that was installed or updated from the repository after the day the key may have leaked should be deleted
   and installed again from the repaired repository. The device does not compare an installed archive with the new
   index when the version number is the same, so a plugin with an archive from the thief stays.

### Plugins installed under K1

The device remembers the key of the index that a plugin came from. After a change of the signing key, the first update
of such a plugin needs a full review, because the source of the plugin changed. When a release no longer has K1, the
catalog shows **Installed from another repository** for the plugin. It gets no update offer and no notice that the
version was withdrawn. The user replaces it from the catalog, and the replacement needs a review too. This holds after a
planned change as well, once a release drops K1.

### Your own repository

A device that uses an own repository has the key that the user typed in the **Public key** field of the dashboard: one
key for each address. A device that has only K1 answers `bad-signature` to an index that K2 signed, and `--revoke`
cannot reach it. Every user must enter the new key by hand, so publish it somewhere other than the repository itself.
When the address and the keys come from the daemon settings and not from the dashboard, `MNDW_REPOSITORY_KEYS` can hold
the old and the new key at once, separated by a comma.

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
10. Key change. Start `mndwd` with `MNDW_REPOSITORY_URL` set to the staging address and `MNDW_REPOSITORY_KEYS` set
    to the public keys of two test keys A and B. Serve an index that A signed, and then one that B signed with
    `--previous-public-key <A.pub> --revoke <A id>`: both report `ok`. Serve an index that A signed with a higher
    serial: it reports `bad-signature`, also after `mndwd` restarts.
11. Lock-out. On a device that has no stored copy of this repository, serve an index that A signed with a high serial,
    and then one that B signed with a lower serial: it reports `older-than-seen`. Restart `mndwd` with the keys of B and
    a third test key C: the index of B now reports `ok`.

After the site is live with the compiled HTTPS address, verify the default address on a device too; a successful
check proves the roots loaded from `/opt/etc/ssl/certs/ca-certificates.crt`. Record the refresh duration on a mips
device against the daemon's 20-second deadline (the host waits 30 seconds).
