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

## Add a plugin

Open **Settings → Plugins** and press **Add plugin**. The dialog lists the plugins of the plugin catalog and has
**Install from file** at the bottom. Either way a new plugin does not run until you [approve it](#approve-a-plugin).

### Install from the catalog

The catalog is signed. The compiled default repository is `https://mndw-plugins.eralde.dev/`; its address and public
keys ship in the mndw release, so a device uses it with no setup. Opening **Settings → Plugins** shows the last
verified catalog and checks the repository once. Nothing checks it in the background; **Check now** in the dialog
checks it again.

Each row shows the plugin's name and description, and a button or a word:

| Row | Button | Result |
| --- | --- | --- |
| Not installed | **Install** | Downloads the offered version and opens its approval dialog. |
| Installed, a newer version is offered | **Update to {version}** | Downloads the update and opens its review dialog. |
| Installed from a file | **Replace with the repository version** | Opens the review dialog of the replacement. |
| Installed from another repository | **Replace with this repository's version** | Opens the review dialog of the replacement. |
| Installed at the offered version | **Installed** (a word) | Nothing to install. |
| Not approved yet | **Awaiting approval** (a word) | Decide it from the list. |
| Built into mndw | **Install** (off) | **Built into mndw.** |
| Built for a newer mndw | **Install** (off) | **Needs mndw {level} or newer.** |
| No archive for this device | **Install** (off) | **There is no build for this device.** |

A row built for an older mndw says **Built for mndw {level}, an older version. It may not work on this device.** and can
still be installed. The dialog has a search field when the catalog offers more than 8 plugins; it matches the name,
description and author.

While the plugin downloads, the row shows **Downloading and checking the plugin…**. The device checks the archive's
size and SHA-256 against the signed catalog, and its manifest against the catalog entry. When that succeeds the dialog
closes and the approval dialog opens. When it fails, the reason is under the row (see
[Catalog install errors](#catalog-install-errors)); if you closed the dialog meanwhile, a notice shows it.

The line at the bottom of the dialog says **Last checked {date}**, **Not checked yet** or **Checking the catalog…**,
and has the link **Check now**. A check that failed leaves the last verified catalog on the device, and the dialog
says why (see [Catalog states](#catalog-states)). When the repository address or key may be the cause, the message has
a **Repository** button that opens the [repository setting](#repository-setting).

### Install from a file

Make the ZIP with `npx mndw zip <plugin-dir>` (see [Validation and packaging](/guides/validation-and-packaging)),
press **Install from file** in the dialog and choose it. The dialog stays open and shows **Uploading {filename}…**
beside the button while the device checks and takes the file. When the device has the file, the dialog closes and the
approval dialog opens. If you close the dialog earlier, the upload goes on and the line shows on the page under
**Add plugin**.

A file the device does not accept shows **{filename}: {reason}** beside the button, with **Dismiss**, and you can
choose another file at once. The reasons include a file that is not a ZIP, an empty or too large ZIP, a backend built
for another architecture, and a plugin name that is built into mndw or still waits for approval. If you close the
dialog, the line moves to the page under **Add plugin** and gets **Choose another file**. A ZIP of a plugin that is
installed already is an update: you review it as described under [Update plugins](#update-plugins).

### Approve a plugin

Every new plugin, from the catalog or from a file, with or without a backend, opens the dialog **Approve “{name}”**
(**Approve backend for “{name}”** when it has a backend). Review what it asks for under **Capabilities**, and its
backend settings if it has a backend. A plugin from the catalog also shows its version, license and a **Source** link.
Plugins run with full access, so approve only plugins from authors you trust.

- **Approve** starts the plugin.
- **Deny** removes it.

If you close the dialog without deciding, the plugin stays in the list with **Awaiting approval** and a **Review**
button, and has no switch. Nothing of it is served or loaded. **Review** opens the same dialog again.

## What the list shows

**Settings → Plugins** lists every plugin with its name and a switch that turns it on or off. A row says more only when
something needs you: **Awaiting approval**, **Failed**, a missing permission with **Grant**, a newer version, or a
warning. Open a row to see its version, **Plugin ID**, its source (**Built-in**, **Uploaded** or **From repository**),
the state of its backend, **Restart backend** and **Delete**. A search field appears above the list when there are
more than 20 plugins.

## Update plugins

After the check, a plugin from the repository that has a newer version shows **Version {version} is available** and an
**Update** button. **Update** downloads the new version and opens a dialog titled **Update “{name}”: {from} → {to}**.
The installed version keeps running, and the plugin keeps its data, until you decide:

- When the update asks for something new, the dialog shows **What changed**. **Approve update** installs it;
  **Decline** drops it.
- When it asks for nothing new, the dialog only asks to confirm. **Update** installs it; **Decline** drops it.

If you close the dialog, the update waits: the row says **Update to {version} waiting** and has a **Review** button.

When two or more plugins have updates that need no review, the list shows **Updates: {count}** and **Update all**. It
opens **Update plugins**, which names the plugins that one confirmation updates, one after another, and the ones that
need a review (for example because they add capabilities, change backend settings, or have a new author); update those
one at a time from the list. Closing the dialog finishes the plugin it is working on and stops.

When the check for updates failed, the list says **Could not check for updates.** with a **Details** link that opens
**Add plugin**, where the reason is shown.

## Plugin processes

**Settings → Diagnostics → Plugin backend status** shows how many **One-off runs (exec)** and **Long-running
processes** the device runs now and allows, the **Protocol versions** it supports, and one line for each approved
plugin with its backend state (for example running, stopped, restarting after a failure, or incompatible), the last
exit and the last error. **Download diagnostics** on the same tab saves the daemon and plugin state for troubleshooting.

## The repository and its messages

### Catalog states

The top of the **Add plugin** dialog reports what the last check found. A stored verified catalog stays usable after
a failed check; the dialog then shows the failure message above it. When the copy is still within its expiry date the
dialog also says **Showing the last verified catalog, valid until {date}.** The third column names the messages that
carry a **Repository** button, which closes the dialog and opens the [repository setting](#repository-setting).

| Result | Host message | What it means |
| --- | --- | --- |
| `never` | The catalog has not been checked yet. | No check has run yet. |
| `ok` | — | The stored catalog was checked successfully. |
| `not-configured` | No plugin repository is set up on this device. | Press **Repository**. |
| `unreachable` | The device cannot reach the repository. Check the device's internet connection and the repository address. | Network, DNS or server failure, or the daemon could not save the catalog to disk. Has **Repository**. |
| `tls-roots-missing` | The device has no trusted certificates for a secure connection. Install the ca-bundle package. | The roots file is missing or unreadable for an HTTPS address. |
| `clock-not-set` | The device clock is not set yet, so the catalog cannot be checked. | The device clock is earlier than 1 January 2026, so it has not been set, or a certificate time check failed; set the clock and check again. |
| `bad-signature` | The catalog signature does not match the repository key. The catalog was not used. | The signature is invalid, the key id is unknown, or the key is revoked. Has **Repository**. |
| `invalid` | The repository's catalog is damaged or not in the expected form. It was not used. | The index failed validation, was too large, or repeated a serial with different bytes. Has **Repository**. |
| `unsupported-format` | The catalog is in a newer format. Update mndw. | Update mndw to read this index format. |
| `older-than-seen` | The repository offered an older catalog than this device has seen before. It was not used. | The device keeps its stored catalog and serial. Has **Repository**. |

When the stored catalog is past `expiresAt` on a device whose clock is set, the dialog shows
**The stored catalog is out of date. It was valid until {date}.** The catalog is still shown. The device records
the highest `serial` it has seen for each of its keys and refuses an index below the highest of them; a lower serial
reports `older-than-seen`, and the same serial with different bytes reports `invalid`.

### Repository setting

Press **Repository** on the heading line of **Settings → Plugins** to change the source. The **Plugin repository**
window shows **No repository is set.**, **Default repository:** or **Your repository:**, the address, and
**Key id: {keyId}** for the stored index. The same button is in the messages of the **Add plugin** dialog listed
[above](#catalog-states); pressing it there closes that dialog first, so only one window is open.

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
keeps the per-key serial memory. When the check that follows **Save** fails, the window shows the reason above the
form, so the address can be corrected at once.

Plugins that are already installed stay on the device. They get updates only from a repository with the same key; a
plugin from a repository with another key is offered **Replace with this repository's version**, not an update.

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
