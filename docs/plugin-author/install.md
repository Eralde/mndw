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

If an approved plugin ships a [removal script](/guides/removal-script) (`backend.removeCommand`), the helper lists it before the first question.
After you confirm, it runs each script once, for at most 20 seconds, before it removes any data, and names a script
that fails or times out. If one does, the helper ends with status 2, so the `&&` above stops: run
`opkg remove --autoremove mndw` yourself afterwards. The helper stops mndwd first and removes nothing while
mndwd or another `mndw-cleanup` is still running: it says so and ends with status 1. End that process (find it with
`ps | grep mndwd`, then `kill <pid>`; restart the device if it will not end) and run the helper again. A plugin that only
has a `remove` handler in its backend is not cleaned up, and `opkg remove mndw` alone runs no plugin script.

## Install your own plugin

From your plugins project, run `npx mndw zip hello-widget` on the plugin folder, then upload the ZIP through plugin management in the dashboard. A new plugin waits for
your confirmation before it runs, with or without a backend: the dialog shows what it asks for, and nothing of it is served
or loaded until you press **Approve**. **Deny** removes it. A plugin with a backend also shows its backend settings in that
dialog. A plugin that was already installed without a backend before this rule stays approved and enabled. See
[Validation and packaging](/guides/validation-and-packaging) for how to prepare the ZIP.

## Install plugins from the catalog

The plugin manager reads plugins from a signed plugin catalog. The compiled default repository is
`https://mndw-plugins.eralde.dev/`; its address and public keys ship in the mndw release, so devices use it by
default and need no repository setup.

Open **Settings → Plugins**. The **Plugin manager** section contains the upload box and the **Plugin catalog**
block. Opening the manager reads the stored catalog and checks the repository once; **Check now** checks it again.
The catalog is not checked in the background. The line above the list says **Not checked yet** or
**Last checked {date}**, or **Checking the catalog…** while a check runs. A failed check keeps the last verified
catalog on the device and the list stays available with **Showing the last verified catalog, valid until {date}.**

Search the catalog by plugin name, description or author. A row shows the localized label and description,
**by {author}**, **Version {version}**, **License: {license}**, a **Source** link when the source address uses
HTTPS, and **Has a backend program** when the offered archive is built for this router's architecture. The button
shows what installing does:

| Row | Button | Result |
| --- | --- | --- |
| Not installed | **Install** | Installs the offered version. |
| Installed, newer version offered | **Install {version}** | Stages an update through the update dialog, same as a file update. |
| Installed from a file | **Replace with the repository version** | Stages a replacement through the update dialog. |
| Installed from another repository | **Replace with this repository's version** | Stages a replacement through the update dialog. |
| Installed at the offered version | **Installed** | Nothing to install. |
| Built into mndw | **Install** (off) | **Built into mndw.** |
| Built for a newer mndw | **Install** (off) | **Needs mndw {level} or newer.** |
| No archive for this device | **Install** (off) | **There is no build for this device.** |

A row built for an older mndw shows **Built for mndw {level}, an older version. It may not work on this device.**
instead of an origin note and can still be installed. A row installed from a file otherwise says
**Installed from a file. The repository version replaces it after you review the changes.** A row installed from
another repository otherwise says
**Installed from another repository. This version replaces it after you review the changes.** An installed row
whose action is not **Installed** also shows **Installed version: {version}**.

Clicking an install button shows a spinner labeled **Downloading and checking the plugin…** while the daemon
downloads the archive, checks its size and SHA-256 against the signed catalog, checks the manifest name and version
inside it and that its manifest matches the index, and then handles the archive like an uploaded ZIP. A plugin
is handled like an uploaded file: it waits for your confirmation, and clicking **Install** does not count as one. The row
shows **Awaiting approval** until you decide. Every new plugin, with or without a backend, and every update or
replacement, opens the approval dialog: for a new plugin, review **Capabilities** (and the backend settings of a plugin
with a backend) and press **Approve** or **Deny**; after **Approve** the plugin appears in **Installed plugins** with the
**From repository** tag; for an update, review **What changed** and press
**Approve update** (or **Update** when no approval is needed) or **Decline**. An update keeps the installed version
running until you approve it. If an install fails, the reason appears under the row and the catalog stays.

### Catalog states

The catalog header reports what the last check found. A stored verified catalog stays usable after a failed check;
the header then shows the failure message. When the copy is still within its expiry date the line says
**Showing the last verified catalog, valid until {date}.**

| Result | Host message | What it means |
| --- | --- | --- |
| `never` | The catalog has not been checked yet. | No check has run yet. |
| `ok` | — | The stored catalog was checked successfully. |
| `not-configured` | No plugin repository is set up on this device. Set one below. | Set the repository below. |
| `unreachable` | The device cannot reach the repository. Check the device's internet connection and the repository address. | Network, DNS or server failure, or the daemon could not save the catalog to disk. |
| `tls-roots-missing` | The device has no trusted certificates for a secure connection. Install the ca-bundle package. | The roots file is missing or unreadable for an HTTPS address. |
| `clock-not-set` | The device clock is not set yet, so the catalog cannot be checked. | The device clock is earlier than 1 January 2026, so it has not been set, or a certificate time check failed; set the clock and check again. |
| `bad-signature` | The catalog signature does not match the repository key. The catalog was not used. | The signature is invalid, the key id is unknown, or the key is revoked. |
| `invalid` | The repository's catalog is damaged or not in the expected form. It was not used. | The index failed validation, was too large, or repeated a serial with different bytes. |
| `unsupported-format` | The catalog is in a newer format. Update mndw. | Update mndw to read this index format. |
| `older-than-seen` | The repository offered an older catalog than this device has seen before. It was not used. | The device keeps its stored catalog and serial. |

When the stored catalog is past `expiresAt` on a device whose clock is set, the header shows
**The stored catalog is out of date. It was valid until {date}.** The catalog is still shown. The device records
the highest `serial` it has seen for each signing key and refuses an older one; a lower serial reports
`older-than-seen`, and the same serial with different bytes reports `invalid`.

### Repository setting

Open **Repository** under the catalog to change the source. It shows **No repository is set.**,
**Default repository:** or **Your repository:**, the address, and **Key id: {keyId}** for the stored index. The
setting opens by itself when the catalog reports `not-configured`.

The form has **Repository address** (hint: **An http or https address that ends with /.**) and **Public key**
(hint: **Optional. Leave it empty for a mirror of the main repository: its key is used. Otherwise paste the key
line, the whole .pub file, or the device line from mndw repo keygen.**). A custom address needs the full base
address ending in `/`; give the matching public key when the repository has its own key. An address without a key
uses the compiled default keys and is refused when the device has none. A device line also sets the address from
its text and overrides the address field, so edit the address before `#` when it is not your repository. An
invalid address shows **This address is not valid.**, an invalid key shows
**This is not a valid public key.**, and another failure shows **Could not save the repository: {error}**. Press
**Save** to apply and check the new repository, or **Back to default** to clear the custom setting;
**Back to default** is off while the default is active. Changing the repository clears the stored catalog but
keeps the per-key serial memory.

The daemon settings are `--repository-url` / `MNDW_REPOSITORY_URL` (default compiled address),
`--repository-keys` / `MNDW_REPOSITORY_KEYS` (comma-separated usign public keys), and `--repository-ca-file` /
`MNDW_REPOSITORY_CA_FILE` (default `/opt/etc/ssl/certs/ca-certificates.crt`). The package depends on `ca-bundle`
for these roots. To run your own repository, see
[publishing a repository](https://github.com/Eralde/mndw/blob/master/docs/plugin-repository-publishing.md).

### Catalog install errors

| Error code | Host message |
| --- | --- |
| `REPOSITORY_NOT_CONFIGURED` | No plugin repository is set up on this device. |
| `REPOSITORY_UNAVAILABLE` | The device has no verified plugin catalog yet. Check the catalog again. |
| `REPOSITORY_VERSION_NOT_FOUND` | This plugin version is no longer offered. Check the catalog again. |
| `REPOSITORY_INCOMPATIBLE` | This plugin cannot be installed on this device. |
| `REPOSITORY_DOWNLOAD_FAILED` | The plugin could not be downloaded. Check the connection and try again. |
| `REPOSITORY_ARCHIVE_MISMATCH` | The downloaded plugin does not match the signed catalog, so it was not installed. |

## Browser script blocking

mndw tells the browser to run only scripts that come from mndw itself. A plugin that builds code from strings
(`eval`), loads a script from another site or uses inline `onclick="…"` attributes stops working. If the plugin runs
such code while it loads, its tile or page says that mndw blocked it; in other cases the plugin only misbehaves, and the
browser console or the diagnostics file shows the reason. Ask the plugin's author for an update. Meanwhile, add this
line to `/opt/etc/mndw.conf`:

```sh
MNDW_CSP=report
```

Then restart mndw:

```sh
/opt/etc/init.d/S70mndwd restart
```

With `report`, the browser no longer blocks scripts. It only reports them, to the browser console and to the
diagnostics file (**Settings → Diagnostics → Download diagnostics**, section `browser content security policy
violations`), and the plugin works. The device still refuses to be shown inside a frame of another site. Remove the
line and restart when the plugin is fixed.

The values are `enforce` (the default), `report` and `off`. Use `report` for a broken plugin, not `off`: `off` also lets
other sites show mndw in a frame. Any other value stops mndw from starting; the restart then reports that the dashboard port was not reported, and the
error (`--csp must be enforce, report or off, got "…"`) is in `/opt/var/log/mndwd.crash.log`. Set it
back to `enforce` or delete the line, then restart, to return to the default.

The dashboard needs Chrome or Edge 97 or newer, Firefox 108 or newer, or Safari 16.4 or newer. On an older browser,
update the browser: older Chrome and Edge, Firefox before 108 and Safari before 16.4 cannot start the dashboard in any
mode. `report` helps only with Chrome or Edge 89 to 96, which start the dashboard but refuse the login while scripts are
blocked. Plugin authors: see the
[content security policy guide](/guides/content-security-policy).

## Troubleshooting

If automatic port detection selects the wrong listener, set `MNDW_DEVICE_PORT=<port>` in `/opt/etc/mndw.conf`.
