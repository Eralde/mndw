# Deployment

mndw is packaged for network devices as a per-architecture IPK. The package
contains the static host, built-in plugins, the `mndwd` binary, the device-port
discovery helper, and an init script.

## Device layout

The installed layout is centered under `/opt`:

```text
/opt/share/www/mndw/                         package-owned host SPA
/opt/share/www/mndw/plugins/                 package-owned built-in plugins
/opt/share/www/mndw/bin/mndw-self-update.sh  self-update helper
/opt/sbin/mndwd                              daemon binary
/opt/etc/init.d/                             daemon init script
/opt/var/lib/mndw/                           selected port, session state, staging
/opt/var/lib/mndw/frontend-port              mndwd's selected browser-facing port
/opt/var/lib/mndw/user-plugins/              durable uploaded user-plugin files
/opt/var/lib/mndw/state.json                 durable plugin metadata and manifests
/opt/var/lib/mndw/legacy/                    preserved legacy 80-mndw.conf files
/opt/tmp/mndw/plugin-runtime/                runtime sockets and leases
/opt/var/mndw/                               self-update lock, intent, pending, installed, rollback
```

Large text assets in the web root (scripts, styles, JSON, SVG, `index.html`) ship
as `<file>.gz` only. `mndwd` sends them with `Content-Encoding: gzip`, or decoded
for a client that does not accept gzip, so `ls /opt/share/www/mndw/shared` shows
`.js.gz` files. Manifests, `bin/` and plugin `backend/` files stay plain. A broken
`.gz` is fixed by reinstalling the package.

The init script at `/opt/etc/init.d/S70mndwd` supports `status` (`check` is an
alias). At boot, it shares a 60-second readiness deadline between waiting for
the router's `br0` IPv4 address and identifying the device `/auth` listener.
If the address wait expires, init tries `192.168.1.1` and allows up to 15
additional seconds for port detection (or less when
`MNDW_START_WAIT_SECONDS` is set below 15). If `ip` is missing, it uses the
fallback immediately and keeps the original deadline. Set
`MNDW_START_WAIT_SECONDS` in `/opt/etc/mndw.conf` to change the readiness
limit; `0` makes one readiness attempt. Startup errors are written to stderr
and to the system log with the `mndw` tag.

User plugins live separately from built-ins and are served by mndwd through its
`/user-plugins/` alias. The state directory is not replaced by an upgrade. A
legacy `80-mndw.conf` is moved to
`/opt/var/lib/mndw/legacy/` before unpacking the new package.

Approved user-plugin files are runtime data, not package-tracked files. During
an upgrade, `preinst` moves them from the legacy
`/opt/share/www/mndw/user-plugins/` directory because the mndwd alias serves
`/opt/var/lib/mndw/user-plugins/`. During removal, `postrm` performs the
same migration before deleting the old app root. `/opt/var/lib/mndw`, its
`state.json`, staging area, and user-plugin files survive remove and reinstall;
`purge` does not change this package-level data-preservation contract. Delete
plugins through management or deliberately remove their durable files for a
clean wipe.

## HTTP server

mndwd serves all browser-facing traffic from one listener:

- static SPA and plugin assets, with fallback to `index.html`;
- `/user-plugins/` alias for durable user-plugin files;
- transparent `/rci`, `/ci`, and `/auth` device proxy with bounded request bodies;
- session-gated `/api` and WebSocket plugin routes.

"Serve all" mode is enabled with `--frontend-dir`; `--frontend-listen` controls
the bind address and defaults to IPv4 `0.0.0.0`. At startup, mndwd selects the
persisted `frontend-port`, then the old `lighttpd-port` migration seed, then
`1189`, followed by remaining ports in the `1190..1289` fallback range. The
selected port is written atomically to `frontend-port`.
Request routing, listener ports, and upstream targets are owned by
[`contracts/routing.md`](../contracts/routing.md).

## Hosted OPKG feed and self-update

Hosted feed artifacts are published under architecture-specific paths:

```text
https://eralde.github.io/mndw-opkg-feed/aarch64-3.10/
https://eralde.github.io/mndw-opkg-feed/mips-3.4/
https://eralde.github.io/mndw-opkg-feed/mipsel-3.4/
```

Use hosted `add_repo.sh` bootstrap. It selects device's exact supported
architecture, installs published public key, creates `mndw-feed.conf` only
when absent, and runs `opkg update` plus `opkg install mndw`. Bootstrap does
not enable `check_signature`, so existing unrelated feeds keep current
behavior. Legacy `build/packaging/install.sh` is local-feed-only and must not
be copied to hosted feed.

The feed is served over HTTPS, and Entware's default `wget` has no HTTPS
support. The bootstrap command runs `opkg update`, installs `wget-ssl` and
`ca-bundle`, then downloads and runs `add_repo.sh`.

Settings -> System update uses server-derived targets. Apply downloads one exact
target IPK into `/opt/var/mndw/pending/`, starts packaged helper with held lock,
and installs that exact path after daemon restart. Revert uses validated
`/opt/var/mndw/rollback/version` pointer and normalized IPK. Check and
apply/revert require normal management session; POST requests require
`X-Mndw-Csrf: 1`.

The settings page can revert a self-update because the package keeps a copy of
the installed `.ipk` in `/opt/var/mndw/installed/`.
The copy is made on every install, including a manual `opkg upgrade mndw`. Two
cases leave no copy, and the next self-update from that version cannot be
reverted: rerunning `add_repo.sh` when that same version is already installed,
and an opkg configured with its own `option tmp_dir` or `option cache`.

## IPK pipeline

`pnpm build-ipk --arch <arch>` performs the following work:

1. install locked workspace dependencies;
2. build the host and shared bundles;
3. pack built-in plugins;
4. build `mndwd` for the selected architecture;
5. verify required staged files;
6. create root-owned ustar data and control archives;
7. emit an architecture-specific IPK.

The bare target map includes `aarch64`, `mips`, and `mipsel`. IPK package
surfaces use `aarch64-3.10`, `mips-3.4`, and `mipsel-3.4` respectively.
`--all` builds the supported set. The package feed contains one entry per
architecture.

Examples still maintained in this repository are packaged separately with
`pnpm build-example-plugins`: one archive for every direct example directory
with a manifest. Backend examples produce one target-labelled archive per
target; no-backend examples produce one archive. The `ping-widget`,
`device-traffic-widget`, `iperf-widget`, `smart-page`, and `device-backup`
examples live in the [mndw-examples repository](https://github.com/Eralde/mndw-examples); their
archives are on its [release page](https://github.com/Eralde/mndw-examples/releases). The UI can
reject an archive whose filename ends in a target suffix when
`show.version.arch` identifies a different target; other filenames retain
normal upload behavior. Every new upload, with or without a backend, waits for approval; a backend is activated
only after it.

Publishing an IPK/feed entry does not provision a device architecture. The
configured opkg architecture list and Entware feed must include the matching
kernel-suffixed target, including `mips-3.4` for big-endian MIPS.

## Adding an architecture or npm platform

### Device architecture

A new bare target needs a Go cross-build environment, an opkg architecture, and
an Entware feed name. Edit these files together:

1. `tooling/cli/src/go-target.ts` — add the target to `PRODUCT_TARGETS` and
   `ZIP_TARGET_CHOICES`, and its toolchain environment to `GO_TARGETS`.
2. `build/targets.ts` — add its `PRODUCT_TARGET_CONFIG` entry with the
   kernel-suffixed `opkgArch` and `entwareFeed` names, and widen the
   `ProductTargetConfig` unions.
3. `build/packaging/feed/index.html` — add the published feed path.
4. `build/packaging/feed/add_repo.sh` — add the kernel-suffixed architecture
   to the accepted list used to pick `FEED_ARCH`.
5. `.github/workflows/publish-opkg-feed.yml` — add it to the signing loop and
   update the hard-coded `arch_dir_count` check.
6. `build/packaging/ci/collect-self-update-opkg-spike.sh` — add it to the
   self-update spike's architecture list.

Build it with `pnpm build-ipk --arch <target>`, then run `pnpm test:build`.
Publishing an IPK or feed entry does not provision the router: its opkg
architecture list and Entware feed must already provide the matching
kernel-suffixed target.

### `mndwd` npm platform package

The CLI ships one prebuilt daemon package per OS and CPU pair:

1. `tooling/cli/src/mndwd-platforms.ts` — add an `MNDWD_PLATFORMS` entry with
   the package name, `os`, `cpu`, `goos`, `goarch`, and binary name. Widen
   `MndwdPlatform['cpu']` when the CPU is neither `arm64` nor `x64`.
2. `tooling/cli/package.json` — add the package to `optionalDependencies` so
   installing `@mndw/cli` selects the matching binary.
3. `build/npm/mndwd/mndwd-<os>-<cpu>/` — run `pnpm build-mndwd-npm` to generate the
   package manifest, README, and binary; commit the manifest and README.
4. `build/npm/pack-all.ts` — add the package to `PUBLISHED_PACKAGES`.

Run `pnpm test:npm` and `pnpm pack-npm` before publishing.

## Install and upgrade

`install.sh` configures the feed, runs `opkg update`, and installs mndw. It no
longer writes a lighttpd ownership policy. On upgrade from an older lighttpd
HTTP server, `postinst` removes stale mndw-owned runtime artifacts, reports the
one-time removal notice when the old policy says mndw owned lighttpd, then
restarts `S70mndwd`. A failed restart retains the old `lighttpd-port` seed for
retry; a successful restart consumes it.

Installation starts mndwd and reports the selected dashboard URL after
`frontend-port` readiness. A deployment should verify:

1. the browser can reach the host;
2. authentication reaches the network device;
3. built-in plugins appear in the list;
4. upload, approval, and backend dispatch work.

## Uninstall

The cleanup helper ships with mndw 0.4.1. On an older version, run
`opkg update && opkg upgrade mndw` first.

`opkg remove mndw` removes package-owned files and temporary mndw state, plugin
runtime sockets and leases, crash logs, `/tmp/mndwd.log*`, the pid and device
URL files, and the empty documentation directory. It preserves durable plugin
state and uploaded plugins under `/opt/var/lib/mndw`, session secrets, the feed
configuration, feed key, and package lists. A modified `/opt/etc/mndw.conf`
may also remain as an opkg conffile.

At the end, the removal scripts list the paths that still exist and print one
command to remove mndw data and unused packages, plus a separate command to
remove the feed. The package's own scripts never remove packages: opkg holds
its lock while they run. The command lists `ttyd` and `wget-ssl` only if opkg
installed them as dependencies (`Auto-Installed: yes` in `/opt/lib/opkg/status`),
and the packages of approved user plugins. In both cases a package is listed only
when it is installed and no other installed package depends on it; the names are
ordered so that opkg accepts every one. `ca-bundle` is never listed: other
programs use it for HTTPS without declaring it as a dependency.

An `opkg install --force-reinstall` can run `postrm remove` while replacing
mndw. That path still cleans temporary state but does not print commands to
delete preserved data or feed files.

For full removal, run the cleanup helper before removing the package:

```sh
mndw-cleanup && opkg remove --autoremove mndw
```

The helper asks once before deleting mndw data and settings, then asks again
before removing installed plugin packages because other programs may use them.
Use `mndw-cleanup --yes` to accept both prompts in an automated shell. A
Keenetic user or token created for mndw in **Users & Access** is not removed;
delete it there separately.

If an approved plugin ships a removal script (`backend.removeCommand`), the
helper lists it before the first question. After you confirm, it runs each
script once, for at most 20 seconds, before it removes any data, and shows each
result when its script ends. A script that fails or times out is reported and
the helper ends with status 2, so the `&&` above stops: run
`opkg remove --autoremove mndw` yourself afterwards. The helper stops mndwd
first and removes nothing while mndwd or another `mndw-cleanup` is still
running: it says so and ends with status 1. End that process (find it with
`ps | grep mndwd`, then `kill <pid>`; restart the device if it will not end) and
run the helper again. A plugin that only has a `remove` handler in its backend
is not cleaned up, and `opkg remove mndw` alone runs no plugin script.

Before starting mndwd, package init discovers the network-device HTTP port by probing
`/auth` on local listeners and checking for `x-ndw2-interactive` or
`x-ndw4-interactive` authentication. Set `MNDW_DEVICE_PORT=<port>` in
`/opt/etc/mndw.conf` when more than one listener matches. The discovered URL is
passed to mndwd as `--device-url`; no compatibility alias is supported. Use
`/opt/etc/init.d/S70mndwd status` to inspect whether mndwd is running and, when
available, its version and dashboard URL. Errors while waiting for the router
or discovering its listener are also sent to the system log under tag `mndw`.

After an upgrade or remove/reinstall, verify the frontend port, legacy backup,
durable user-plugin files, and `/opt/etc/mndw.conf`. A real-device smoke test is
mandatory even when local and CI tests pass. Release of this migration also
requires target Entware verification of opkg lifecycle ordering and that
`/opt/share/www` and `/opt/var/lib` share a filesystem; host shell tests do not
prove either condition.

The daemon keeps operational logs in RAM at `/tmp/mndwd.log`, rotating once to
`/tmp/mndwd.log.1` at 512 KiB. Diagnostics include the current log, its backup
when needed, and any non-empty `/opt/var/log/mndwd.crash.log`. On startup, init
moves a non-empty crash log to `/opt/var/log/mndwd.crash.log.1`, replacing the
older backup, then captures the new run's stdout and stderr in the current crash
log. The current crash log and one previous trace survive a router reboot;
bounded operational logs in RAM do not. The legacy `/opt/var/log/mndwd.log` is
removed during upgrade.

For listener diagnostics, inspect the selected port, current mndwd log, device
discovery, and live listeners:

```sh
cat /opt/var/lib/mndw/frontend-port
grep -a -- '--frontend-dir' /tmp/mndwd.log
sh /opt/share/www/mndw/bin/mndw-device-port.sh detect 192.168.1.1
netstat -lnt 2>/dev/null
```

## Troubleshooting

- After the router's LAN address changes, mndwd restarts itself in the
  background with the new `br0` address; wait for the restart, then open the
  dashboard at the new address.
- The device web-interface port is detected only at startup. After changing
  that port, run `/opt/etc/init.d/S70mndwd restart`.

## Security boundary

The daemon is the security boundary for executable plugin capabilities. In
production:

- management requires a valid router session;
- an uploaded plugin, with or without a backend, is staged before approval and nothing of it is served until then;
- HTTP/WebSocket route access is gated by approval and enabled state;
- public route access is explicit and visible during review;
- request size, execution time, and concurrency are bounded;
- approved commands and service children run with the daemon's device privileges.

mndwd also sends a content security policy with every response, unless the response
carries its own. It blocks scripts that do not come from mndw (`eval`, inline
scripts other than mndw's own, scripts from other sites) and stops other sites
from showing mndw in a frame. `MNDW_CSP` in `/opt/etc/mndw.conf` (`--csp`)
selects the mode:

- `enforce` (default): scripts are blocked and framing by other sites is refused.
- `report`: scripts are only reported, in the browser console and in the
  diagnostics file, so a broken plugin keeps working. Framing by other sites
  stays refused. Use this mode first when a plugin breaks.
- `off`: mndwd adds no policy header at all. Other sites can then show mndw in
  a frame, because mndwd sends no `X-Frame-Options` either. Use it only to show
  mndw inside another dashboard on purpose.

A response that has its own `Content-Security-Policy`, such as one from a plugin
backend or the device, keeps it in every mode. A value other than these three
stops mndwd at start; any mode but `enforce` writes a warning to the log. The
mode is read once, so restart with `/opt/etc/init.d/S70mndwd restart` after a
change.

The service requires authentication for upload, approval, and shell execution;
unsafe management mutations also require `X-Mndw-Csrf: 1`. `--dev`
intentionally bypasses session checks but does not bypass that CSRF requirement,
so it must not be used as a production configuration.

## Device-like validation

The blocking CI target is a plain Alpine container using BusyBox `/bin/sh`,
with the daemon built for Linux amd64 and opkg stubbed. This catches shell
scripts that work on a development shell but fail on a router-like shell.

An optional Entware harness exercises real opkg installation when dependency
management changes. It is non-blocking because it downloads an external
toolchain and feed.
