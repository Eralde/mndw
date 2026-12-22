# Install mndw

## Prerequisites

Install Entware (OPKG) on the router and make sure you have shell access to it. Follow the
[Entware installation guide](https://support.keenetic.com/titan/kn-1811/en/20980-installing-the-entware-repository-on-a-usb-drive.html);
this guide covers installing mndw after Entware is ready. The feed is served over HTTPS, and Entware's default `wget` has
no HTTPS support, so the command below installs `wget-ssl` and `ca-bundle` first.

## Install

Run this command in the OPKG shell:

```sh
opkg update && opkg install wget-ssl ca-bundle && wget -qO- https://eralde.github.io/mndw-opkg-feed/add_repo.sh | sh
```

The script detects the router architecture (`aarch64-3.10`, `mips-3.4`, or `mipsel-3.4`), installs the feed's public
key, adds the feed configuration if it is not there yet, runs `opkg update`, and installs the `mndw` package. The feed
source is [mndw-opkg-feed](https://github.com/Eralde/mndw-opkg-feed).

## Open the dashboard

The installer prints the dashboard address. When port 1189 is free, it is typically `http://<router>:1189`. To find
the selected port later, run:

```sh
cat /opt/var/lib/mndw/frontend-port
```

Log in with the router account.

## Upgrade

In the dashboard, open **Settings → Update mndw**. From a terminal, update the package lists and upgrade mndw:

```sh
opkg update && opkg upgrade mndw
```

First-time installs use the `wget` command above. For an existing installation, run `opkg update && opkg upgrade mndw`.

## Uninstall

`opkg remove mndw` removes temporary update files, plugin sockets and leases, crash logs, `/tmp/mndwd.log*`,
and daemon pid and device URL files. Uploaded plugins, plugin state, session secrets, feed configuration, feed key, and
package lists remain. Removal prints existing paths, one command to remove data and package names, and a separate
command to remove the feed.

The first command lists `ttyd` and `wget-ssl` only if opkg installed them as dependencies (`Auto-Installed: yes` in
`/opt/lib/opkg/status`), and the packages of approved user plugins. In both cases a package is listed only when it is
installed and no other installed package depends on it. `ca-bundle` is never listed: other programs use it for HTTPS
without declaring it as a dependency. Package removal scripts do not call `opkg`; opkg keeps its package lock while
they run.

The cleanup helper ships with mndw 0.4.1. On an older version, update it first:

```sh
opkg update && opkg upgrade mndw
```

To remove mndw data first, then remove the package and unused dependencies, run:

```sh
mndw-cleanup && opkg remove --autoremove mndw
```

The helper prompts before deleting mndw data and settings, then asks again before removing installed packages declared
by approved user plugins. Use `mndw-cleanup --yes` to accept both prompts in an automated shell. A Keenetic user or
token created for mndw in **Users & Access** is not removed automatically; delete it there separately.

## Install your own plugin

From your plugins project, run `npx mndw zip hello-widget` on the plugin folder, then upload the ZIP through plugin management in the dashboard. A plugin
with a backend must be approved before it can run; a plugin without a backend installs directly. See
[Validation and packaging](/guides/validation-and-packaging) for how to prepare the ZIP.

## Troubleshooting

If automatic port detection selects the wrong listener, set `MNDW_DEVICE_PORT=<port>` in `/opt/etc/mndw.conf`.
