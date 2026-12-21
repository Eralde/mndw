# device-backup-page

A page plugin that has the router save its full configuration backup to a disk. It runs on a schedule or on
demand, keeps the newest copies, and lets you download any of them to your computer. It can also send each new copy
to a cloud service (WebDAV or S3). A Go service backend does the work. The page shows the state and edits the
settings.

The router makes the backup file itself. The plugin sends the router's `copy` command and then names, lists and
trims the files.

## What it does

- Saves a backup to a folder on a disk, by schedule or with "Back up now".
- Keeps the newest N copies (1 to 30, default 7) and deletes older ones after a new copy is saved.
- Lists the copies with their time and size, and lets you download or delete each one.
- Shows the last run, the next run and why a run failed.
- Optionally sends every new confirmed copy to a WebDAV or S3 cloud service and keeps the newest few there
  ([Cloud copy](#cloud-copy)).

What it does not do:

- **No restore.** To restore, open the router's web interface and load the file there. A copy that is only in the
  cloud is downloaded from the cloud service first.
- **No cloud-only mode.** The disk always keeps its copies. Sending to the cloud never deletes a copy on the disk.
- **No download or delete of cloud copies on the page.** The page only shows which copies are in the cloud.
- **No stop button.** The router cannot cancel a `copy` that has started.
- **No internal flash.** Only USB disks and a built-in NVMe drive are offered; a swap partition is left out.

## Dashboard tile

The dashboard tile is 4 by 4 cells (at least 3 wide and 4 tall, so the buttons stay in view in Russian too). It shows
the last backup time the way the page does: coloured by how the run went, with the outcome word added only when the run
did not succeed. The next scheduled time follows when one exists. **Back up now** starts a backup with the same rules as
the page: it is off, with the reason shown, when the page would refuse, and a line replaces it while a backup runs. **Go
to copies** opens the page. The tile reads the same status endpoint as the page.

## What you need

- A disk with a file system the router mounts: a USB disk plugged into the router, or a built-in NVMe drive.
- A **security key** set on the router (the router's web interface calls it that; the router uses it to encrypt
  backups). The router makes a full backup only when one is set. Set it on the page, in the Security key card at the top of
  the Settings tab: press Set the key (Change the key when one is set), type the key twice in the dialog and press the
  button. While you type, the page asks the router how strong the key is (the same `system backup password validate`
  check, through your own router session, after a pause of 300 ms) and shows it the way the router's own forms do: the
  key field has an eye button to show the key, under it a bar of three equal segments (weak: one red; average: two
  amber; strong: three green; grey before the first answer) and one line of words. The router's low, fair and good are
  weak, average and strong. Before an answer the line is the hint (at least 8 characters, 15 or more is best). A weak
  key puts the field in the error style and the line gives the reason: too short (the router wants at least 8
  characters; 15 or more is best), too common, spaces or non-Latin letters, or longer than 64. Set stays off while the
  key is weak, since the router refuses such a key, and also while the check for the text in the field is still on its way (so a
  key the router would call weak is not sent first); a check that has not answered 3 s after the last keystroke stops
  holding it back. Cancel is off while the key is being sent; if the dialog is closed anyway (Escape), the page reads
  the key state from the router again when the request ends. The second field has no bar; if the two differ, it says so. If
  the check cannot be made, you can still try to set the key. The page sends the key once, straight to the router through your own router session
  (the same `system backup password set` command the web interface uses), never through the plugin's backend. Nothing
  keeps the key: the plugin does not store, log or show it, and the fields are cleared after the request. You need the
  key to restore a backup, and the router cannot show it again, so keep it somewhere safe. Changing the key does not
  re-encrypt the copies already on the disk: they keep the old key. You can also set it in the router's web interface
  (Back up and restore).
- mndw with the router session enabled in Settings. Without it mndwd does not start the backend.
- For the cloud copy only: an account on a WebDAV or S3 service, and the `ca-bundle` package on the router (the list of
  certificates the router trusts). mndw installs it when you approve the plugin, so there is nothing to do unless the
  page says the router has no such list. Then run `opkg update && opkg install ca-bundle`.
- The capability below, approved when you install the plugin.

### Capability

| Capability                     | Why                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| `persistent-rci-session:write` | `copy` writes a file, so the router session must allow writes. A write grant includes read. |

With this capability the backend sends only these router commands: `show media`, `show clock date`,
`show system backup status`, `show version`, `show system mode`, and `copy` from `flash:/backup`, plus a probe that
asks whether the firmware knows `system backup password set` (the page sends the same probe; a firmware that does not
know the command has no full backup). Nothing from a request goes into `copy` as free text. The disk UUID, the folder
and the temporary name are checked against fixed patterns first.

mndwd must also be new enough: it needs the 60 second limit for router calls and the download that is cut only when
no data moves. With older builds a backup is cut at 30 seconds and a large download can stop early.

## Where the files go

- **Disk.** Pick it on the page. The list holds USB and NVMe partitions that have a UUID. A disk that is not mounted, or whose
  file system is flash or memory (`ubifs`, `jffs2`, `squashfs`, `tmpfs`, `ramfs`, `overlay`), is listed with the
  reason and cannot be chosen. If Entware's `/opt` is on the disk, the page warns that a failing disk loses both.
- **Folder.** One folder on the disk, `mndw-backups` by default. Use letters, digits, dot, dash and underscore, up to
  64 characters, not starting with a dot (the field says so when the name is not valid). The plugin creates it with mode
  0700. Two routers of the same model on one disk need different folders.
- **File name.** The firmware's own format: `<hw_id>_<sandbox>_<release>_<mode>_backup_<time>`. For example
  `KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z`. The time is when the run started, by the
  router's clock, in UTC. Each field keeps only letters, digits, dot and dash, up to 64 characters. A field the router
  does not give becomes `unknown`.
- **While the router writes.** The file is called `mndw-incoming-<12 letters or digits>`. When the router reports
  success, the plugin checks the file is at least 1 MiB and renames it.
- **Plugin data.** Settings, the list of copies and the last run are in the plugin's data directory
  (`settings.json`, `index.json`, `state.json`). If `index.json` is lost, the plugin rebuilds it from the folder. It
  takes only files in the firmware's name format that belong to this router's model. The cloud settings, with the
  cloud password or key, are in `cloud.json`, and what was sent in `cloud-state.json`
  ([Where the cloud password lives](#where-the-cloud-password-lives)).

Choosing another disk or folder starts a new list. Copies in the old place stay where they are.

### Retention

After each confirmed copy the plugin keeps the newest N and deletes the rest. It deletes only files it lists. A
symbolic link or a folder in the backup folder is never followed and never deleted. A copy marked `.unconfirmed` (see
`timeout` below) is deleted only when a newer confirmed copy exists.

## Schedule

The schedule is one cron line with five fields: minute, hour, day of month, month, day of week. The page has quick
choices (every day, weekly, monthly) that fill the line in, and a **Custom** field. Under the field it shows the line in
words and the next 5 runs. The default is `30 3 * * *`, every day at 03:30. The schedule is off until you choose a
disk and turn it on.

- **Going back to a choice.** Each choice gets back what it held when you left it: Weekly its weekday, Monthly its
  day, Custom its text. So saved "Friday" → Every day → Weekly is Friday again, not Monday, and Save goes off. The
  time is shared by the quick choices. Custom keeps the cron on screen when it is the saved one; otherwise it
  gets back the text you typed last or the saved Custom text. Saving, or a saved schedule that changes, drops these
  memories.
- **Time zone.** Runs are matched in the router's time. The backend reads the zone rule from `show clock date`
  (`tz[0].rule`) every hour. If the router gives no usable rule, the schedule runs in UTC and the page says so.
- **Syntax.** Numbers, `*`, ranges `a-b`, lists, and steps `*/n`, `a-b/n`, `a/n`. Month and weekday names work. 0 and 7
  are both Sunday. Seconds, `@daily`, `?`, `L`, `W`, `#` and `TZ=` prefixes are refused.
- **At most once an hour.** The minute field must be one number. `0 * * * *` is allowed. `*/15 * * * *` is not.
- **Day rule.** As in Vixie cron: when both day of month and day of week are restricted, a day matches if either
  matches. With a `*` step such as `*/2`, both must match.
- **`*/N` in the day of month** counts from the 1st of each month, so `*/2` runs on the 31st and again on the 1st.
- **Daylight saving.** A wall time the clocks skip runs once, shifted by the gap. A wall time they repeat runs once,
  at the first occurrence.
- **Never runs.** A line with no run in the next 8 years (for example 30 February) is refused.

### Missed runs and retries

- The backend wakes every minute and compares the router's clock with the next slot.
- If the plugin or the router was off at a slot, the latest missed slot runs once when it is less than 24 hours old.
  An older one is skipped and the page shows "A backup planned for … did not run".
- Slots before the last run or the last save count as done. A schedule looks forward from the moment it is saved.
- After a start, the first scheduled run waits up to 10 minutes for the disk. After that it runs and fails with
  `disk-missing` if the disk is still away.
- A router clock before 2026 counts as not set, and nothing runs until it is set.
- A failed scheduled run is tried again after 30 minutes, at most 3 times. A retry is dropped when the next scheduled
  run comes first. A manual run is never retried. Waiting retries are not kept over a restart.

## Cloud copy

The plugin can send each new backup to a cloud service, so a copy survives the loss of the disk or the router. It is
off until you set it up. In the **Settings** tab, the **Cloud storage** card holds everything. Its values are saved with the tab's one **Save**
(see [The page itself](#the-page-itself)); **Check connection** tests them first if you want.

### Set it up

1. Choose the storage type. The (?) next to it names services for each (WebDAV: Nextcloud, Koofr, Yandex Disk and
   many home servers; S3: Backblaze B2 and other storage that works like Amazon S3).
   - **WebDAV**: give the server address (it starts with `https://`, for example
     `https://cloud.example.com/remote.php/dav/files/YOUR-LOGIN/`), the login and an app password.
   - **S3**: give the server address (only `https://host`, nothing after it), the region, the bucket, the access
     key and the secret key. The (?) in the **Secret key** field gives Backblaze B2's names for the two keys
     (keyID and applicationKey). For B2's Lifecycle advice see [Retention in the cloud](#retention-in-the-cloud).
2. Use an app password or a key made for this purpose only, not your main password. If the service lets you limit it
   to one folder or bucket, do.
3. Pick the folder in the cloud. The default is `mndw-backups`. It is created if it is missing. Use up to 4 levels
   separated by `/`, each up to 64 characters of letters, digits, space, dot, dash and underscore. On S3 the folder is
   the start of each object's name.
4. Set **Copies to keep in the cloud** (1 to 30, default 7) or tick **Do not delete in the cloud**.
5. Turn on **Send every new copy to the cloud** and press the tab's **Save**.

**Save** does not test the cloud. **Check connection** (in the card) does, and saves nothing: it tests the values on
screen by sending a 16-byte file named `.mndw-check-…`, reading the folder and deleting the file, within 20 seconds. If
the test fails, the card shows why; the settings can still be saved, and the copies then go to the cloud once the
problem is gone. A password or key left empty (shown as "Set") is checked with the stored one, but only for the same
address. If the account may not delete but **Do not delete in the cloud** is on, the test passes with a note, and each
check then leaves its 16-byte `.mndw-check-…` file in the cloud folder; delete them yourself.

Rules the page enforces:

- Only `https://` addresses work, and the certificate must be one the router trusts. A home server needs a real
  certificate, for example from Let's Encrypt; a self-signed one fails. The plugin does not follow a redirect to another
  address, and does not use a proxy.
- A saved password or key is never shown again; the page shows "Set". If you change the storage type or the server
  address (and, for S3, the bucket), type the password or key again.
- **Routers of the same model need separate folders.** Cleaning up leftovers works per model (see below), so two
  routers of one model in one folder can delete a file the other is still sending. Routers of different models can share
  a folder.

### What is sent, and when

- The file is the backup the router made, unchanged. It is encrypted with the router's security key, so the cloud
  service cannot read it. Its name shows the model, the firmware and the time.
- After each backup that the router confirmed, the plugin sends the newest confirmed copy that it has not sent yet. A
  copy marked `.unconfirmed` is never sent.
- Saving the settings with the cloud on also sends the newest copy at once, if it is not in the cloud yet.
- **A backup run comes first.** Starting a backup stops a send in progress, so the router's own `copy` is not slowed.
  When the backup ends, the newest copy that is not sent yet goes out. A stopped send does not use up a retry.
- **With the schedule off, nothing new is sent by itself.** A copy goes out after each successful backup, so with the
  schedule off only **Back up now** (and **Send now**, or saving the cloud settings, for a copy not yet sent) sends
  anything. The cloud card and the backup card say so while the cloud is on and the schedule is off. Without a disk
  there are no copies to send, and the cards say that instead.
- **Send now** (in the backup card on the Copies tab) sends the newest confirmed copy. It is off while the cloud is
  off, a backup runs, no disk is connected, no copy exists, or the newest copy is sent or on its way. The reason under
  it tells the last two apart: "Sending to the cloud…" with a spinner and the bytes sent while an upload goes (or a
  send was just asked for), "The next try is already planned." while a failed send waits for its retry, and "The
  newest copy is in the cloud." once it is there. The backend answers `cloud-already` for all three.
- How a copy gets there:
  - **WebDAV:** the plugin creates the missing folders, sends the file under a temporary name
    (`.mndw-upload-<name>`), checks its size on the server, and renames it to the final name without overwriting.
    The account therefore needs the right to rename files, also with **Do not delete in the cloud**.
  - **S3:** one `PUT` of the whole object with its SHA-256 hash, then a size check.
  - If the cloud already holds a file of that name and size, the copy counts as sent. A file of that name and another
    size is left alone, and the page shows that a different file is in the way.
- There is no resume. A broken send starts the whole file again. No byte moving for 60 seconds counts as a stalled
  transfer; one send may take up to 2 hours.

### Retention in the cloud

After a good send the plugin keeps the newest N copies **that this router sent here** and deletes the older ones. A
copy that another router sent, a file you put there, or a copy sent before you changed the destination or
disconnected is not touched, and does not count toward N. The plugin remembers the last 64 copies it sent; if you
delete a copy in the cloud yourself, it drops out of the count.

- **Do not delete in the cloud** stops this. Old copies stay until you delete them, so the storage keeps filling up.
- Whichever you choose, after a good send the plugin also deletes the leftovers of interrupted sends (files starting with
  `.mndw-upload-`) of **this router model** that are older than the copy just sent. The model, not the router, is in
  the copy's name, so same-model routers in one folder clean up each other's leftovers. The key must be allowed to
  delete them.
- Sending never deletes a copy on the disk, and the disk's own retention does not touch the cloud.
- **Backblaze B2**: a bucket keeps old versions of a deleted file. Set the bucket's Lifecycle to "Keep only the last
  version", or old copies keep using space. The plugin sends a plain delete and does not remove versions.

### Retries

A send that fails for a reason that may pass is tried again after 5 minutes, then after 30 minutes, then after 2 hours:
four tries in all. Then it waits for the next backup, **Send now** or a saved change of the settings. These are
retried: a wrong clock on the router (a router that has just started has an old date and fails the certificate check
until the clock is set), a server error, a name the router cannot find, a server that does not answer or stops
answering, a send that takes over 2 hours, a different size on the server, a disk that is away and a copy that cannot be
read. Everything else (a refused login, a missing folder, no space, a certificate that fails) is not retried: fix the
cause and press **Send now** or save.

A waiting retry is not kept over a restart of the plugin or the router. The copy that is still owed is tried again at
once after the start, and that counts as the next try, so a backend that dies on every send stops after the last one.
A new backup or a saved change of the settings cancels a waiting retry; the newest copy that is not sent yet then
goes out as a fresh first try.

### What the page shows

- In the backup card (Copies tab), the line **In the cloud:** (shown once the cloud is on or something was sent) says
  "N copies, newest …". It counts what this router
  sent to the current destination and still saw in the folder at its last send, at most 64. It is not a listing of the
  cloud. While a send runs, the line under **Send now** shows a spinner and how many bytes are sent. After a failure it
  names the step, the server's answer and the next try.
- The list of copies marks each copy that is in the cloud with the badge **In the cloud**; its tooltip (the `title`)
  gives the time it was sent.
- The status chip next to the title becomes a **Warning**, "The last copy did not reach the cloud", when the last
  send failed, no retry is waiting and no error applies (an error of the backup itself shows instead). It goes away
  after the next good send, or when you turn the cloud off.
- The page shows each failure as a sentence. The codes behind them:

| Code                  | What it means                                          | Retried | What to do                                                    |
| --------------------- | ------------------------------------------------------ | ------- | ------------------------------------------------------------- |
| `cloud-auth`          | The service refused the login, password or key.        | No      | Check them and that the app password is still valid.          |
| `cloud-forbidden`     | The account may not do this step (the step is named).  | No      | Check what the app password or key may do.                    |
| `cloud-not-found`     | The address, folder or bucket was not found.           | No      | Check the address and the names.                              |
| `cloud-full`          | No space, or the file is too big for the service.      | No      | Free space in the cloud.                                      |
| `cloud-region`        | The region does not match the bucket.                  | No      | Use the region the service shows for the bucket.              |
| `cloud-moved`         | The server redirected the request.                     | No      | Use the address the service gives for access.                 |
| `cloud-tls`           | The server's certificate failed the check.             | No      | Use a trusted certificate; a self-signed one does not work.   |
| `cloud-no-roots`      | The router has no list of trusted certificates.        | No      | `opkg update && opkg install ca-bundle`.                      |
| `cloud-exists`        | A different file of that name is in the folder.        | No      | Move or rename it.                                            |
| `cloud-list-too-big`  | The folder holds over 10,000 entries.                  | No      | Use a separate folder.                                        |
| `cloud-clock`         | The certificate is not valid yet, or has expired.      | Yes     | Check the router's date and time.                             |
| `cloud-server`        | A server error or an answer the plugin cannot read.    | Yes     |                                                               |
| `cloud-dns`           | The router could not find the server.                  | Yes     | Check the address and the router's internet connection.      |
| `cloud-unreachable`   | The server does not answer, or the transfer stalled.   | Yes     |                                                               |
| `cloud-timeout`       | One send took over 2 hours.                            | Yes     |                                                               |
| `cloud-bad-size`      | The server kept a file of another size.                | Yes     |                                                               |
| `cloud-disk-away`     | The disk with the copies is not connected.             | Yes     | Plug the disk in.                                             |
| `cloud-read-failed`   | The copy on the disk could not be read.                | Yes     | Check the disk.                                               |

Two more are warnings, not failures: the send worked.

- `cloud-delete-failed`: after the send, an old copy could not be deleted in the cloud, so it stays there; the next
  send tries again. With **Do not delete in the cloud** on, the file in question is a leftover of an interrupted send
  (its name starts with `.mndw-upload-`); delete it yourself if the account may not.
- `cloud-delete-refused`: **Check connection** found that the account may not delete files, and **Do not delete in the
  cloud** is on. Copies are still sent, but a leftover of an interrupted send stays until you delete it. Without that
  option the same refusal fails the check as `cloud-forbidden`.

## Where the cloud password lives

- In `cloud.json` in the plugin's data folder (on a router, `/opt/var/lib/mndw/plugin-data/device-backup-page/`). The
  folder is mode 0700 and the file 0600, owned by root. The password or key is **not encrypted**: a key kept beside
  the file would protect nothing.
- It is not in `settings.json`, so the ordinary settings never pass through the code that writes it.
- Anyone with SSH access and any approved plugin backend can read it, because everything runs as root.
- `/opt` is often on the same USB disk as the copies. Whoever takes the disk has both the copies and the password.
  So use an app password or a key made for this purpose, limit it to one folder or bucket where the service allows
  (Nextcloud cannot; S3 keys can be limited to a bucket, and, with **Do not delete in the cloud**, to no delete right),
  and revoke it in the service if the disk is lost.
- **The page never gets it back.** No route returns the password, whole or in part; the page learns only that one is
  set. The browser sends it once, in the body of the save request, never in an address. The page clears its field after
  the answer. That request travels as the router login does: plain HTTP in the LAN, unless you open mndw over HTTPS.
- **A stored password goes only to the address it was typed for.** Changing the storage type, the scheme, host or port
  of the address (or the S3 bucket) asks for it again, also when the settings are saved without a check.
- **Logs.** The plugin logs the end of each send (copy name, code, the server's HTTP status, the step, how long, the
  server's host name) and what the retention did. It never logs the password, key, login or access key, the full
  address or path (a Nextcloud path holds the user name), a request or response header, or a response body.
- **What leaves the router:** the backup file and the requests to the one configured server, over HTTPS with verified
  certificates. Nothing else, to no other host; no telemetry.

## Remove the plugin

- **Disconnect the cloud** (the button at the bottom of the card) erases the stored login, password or key and what the
  plugin remembers about the sends, and stops sending. The copies already in the cloud stay there, and the plugin never
  deletes them afterwards, since it no longer knows which ones it sent. The router's security key is not affected.
- **Deleting the plugin** in Settings > Plugins deletes its saved data, the cloud password included, unless you tick
  **Keep the plugin's saved data and settings** in the confirmation. If some of the data could not be removed, mndw
  says so. An update of the plugin never touches it. The copies on the disk are not plugin data and stay; delete them
  yourself if you want them gone.
- **Either way, cancel the app password or key in the cloud service itself.** On flash storage the erased bytes may
  stay on the medium for a while, and a kept copy of the data still holds the password.

## When something goes wrong

The page shows the code as a sentence. These are the codes of the last run.

| Code                   | What it means                                                  | What to do                                                                                      |
| ---------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `no-disk`              | No disk is saved in the settings.                              | Choose a disk and press Save.                                                                   |
| `no-password`          | The router says no security key is set.                        | Set the security key in the card on this page.                                                  |
| `unsupported-firmware` | The router does not know `system backup password set` (probe). | This firmware has no full backup. Update it.                                                    |
| `disk-missing`         | The disk is not connected, not mounted or not known to the router, or the folder vanished during the run. | Plug the disk in and wait for the router to mount it. Press Refresh disks.                      |
| `disk-unsupported`     | The disk is on flash or a memory file system.                  | Use a disk with a normal file system.                                                           |
| `no-space`             | Free space is under 1.5 times the newest copy (64 MiB when there is none yet). | Free space on the disk or delete old files.                                           |
| `copy-failed`          | The router refused `copy`. The router's message is shown.      | Read the message. Check the security key and the disk.                                          |
| `timeout`              | The router did not answer in time (mndwd waits 60 seconds, the plugin 65). | See the note below.                                                                             |
| `no-access`            | The router session refused the call, or there is none.         | Grant write access to the plugin and enable the router session in Settings.                     |
| `bad-copy`             | The router said "copied" but the file is missing or under 1 MiB. The plugin removes it. | Run again. If it repeats, check the disk.                                                       |
| `io-error`             | The plugin could not read or write files on the disk.          | Check that the disk is healthy and not read-only.                                               |
| `unsafe-folder`        | The folder is a symbolic link, not a plain folder, or on another file system than the disk. | Remove it from the disk or choose another folder name.                                          |
| `name-collision`       | A file with the same name exists already. It is left alone.    | Run again. The name holds the start time to the millisecond.                                    |
| `previous-copy-active` | A file from an earlier run is still growing. The router may still be writing it. | Wait a few minutes and run again. No new copy starts until it stops.                            |

About `timeout`: the router cannot be told to stop, and it may finish the file after the plugin gave up. The plugin
waits up to 60 seconds for the file to stop growing. A file under 1 MiB is deleted. A larger one is kept with the
suffix `.unconfirmed` and shown as "The router did not confirm this copy". A file still growing is left, and the next
run looks at it first.

### The page itself

Next to the title the page shows one status chip, read at a glance on both tabs:

| Chip                      | When                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| **Runs on schedule**      | The schedule is on and nothing below is wrong. Hover or focus the chip: a tooltip gives the time of the next backup (the "Next backup" of the backup card). Off and Error have no tooltip. |
| **Off**                   | The schedule is off (this includes a fresh install with no disk chosen) and nothing is wrong. |
| **Error** and a short reason | The first of these that applies: the backend is not available (no write access, not approved, disabled, not answering); this firmware has no full backup; no security key; the disk is not connected; not enough free space on the disk; the last backup failed. |
| **Warning** and a short reason | No error applies, but the cloud is on and the last send to it failed for good: "The last copy did not reach the cloud". |

A cloud problem never turns the chip to Error, since the copy on the disk is fine. Nothing is shown while the page loads or while the backend starts. A problem wins over "Off": a missing key or a disk
that is gone matters for a manual backup too. "The last backup failed" stays until a backup succeeds. A copy the router
did not confirm is a warning in the backup card, not an error. "Not enough free space" is the run's own rule (free
space under 1.5 times the newest copy, or 64 MiB before the first one), which the backend reports with the copies, so
the chip and a refused run agree.

The page has two tabs. It opens on **Copies**; the choice of tab lasts until you leave the page, and the page's own
refreshes do not change it.

- **Copies:** the run card (what is running, "Last backup: <time>" with the time in green, amber or red for the
  outcome and, for a failure, the reason under it, the next backup, "Back up now") and the saved copies. The list has a
  Backup column (the file name, with the date and time it was saved under it in smaller grey text), the size, and
  Download and Delete. The card shows how long the last backup took, so you can see a slow router
  approach the 60-second limit; the list has no duration column, because nothing can be done with it. A size such
  as `12.3 MB` never breaks across lines, a file name stays on one line, and Download and Delete always stand in one
  row: on a narrow tile the table scrolls sideways instead. A copy that is in the cloud carries the badge **In the cloud**. The file name, the size, Download and Delete share one
  baseline; the saved date hangs under the name.
- **Settings:** the security key at the top (its title with a "Set" or "Not set" badge, and a button that opens the dialog), then **Storage** (the disk,
  the folder and the copies to keep), the schedule and the **Cloud storage** card ([Cloud copy](#cloud-copy)). One
  **Save** and one **Cancel** serve the whole tab (storage, copies to keep, schedule and cloud). They stand in a bar
  stuck to the bottom of the page's scroll area, so they stay in reach; at the end of the scroll the bar rests below
  the last card. The bar is there only while the tab has something to save: it appears on the first change and goes
  when the changes are put back, after Cancel, or about 3 seconds after "Saved". It stays while a Save runs and while
  it names a problem. Save sends the settings, then the cloud settings if they changed, without testing the cloud. If the
  cloud part is refused, the other settings stay saved, the cloud card shows the field that was refused, and the bar
  says the cloud settings were not saved. Cancel puts every field back to the saved values and clears the cloud
  password or key you typed. **Set the key** (the router dialog) and **Disconnect the cloud** are separate actions
  that happen at once. Moving to the Copies tab with unsaved changes asks first, and the changes are dropped when you
  leave. Save and Cancel are on only while the tab differs from the
  saved values (and not while the cloud card checks). The bar says "Saving…", "Saved" or "Unsaved changes", and
  names a form problem. Spaces and leading zeros do not count as a change (`07` copies is 7; `30  03 * * *` is
  `30 3 * * *`). A status answer that was asked for before a save does not bring the old settings back into the form.
  The header and the run button judge the disk only by a read of the copies that succeeded for the chosen disk: after
  a failed read or a new disk they say nothing about space or presence until the next good read.
  - The disk list starts with **Not selected**. Saving it clears the disk: the schedule is turned off, no backup runs
    and nothing is sent to the cloud; the copies already on the disk and in the cloud stay, and the cloud settings
    stay saved. While it is on screen, one line says "Choose a disk to make backups and send them to the cloud." and the
    folder, the copies to keep, the schedule and the cloud card are dimmed (the cloud values stay editable). Choosing
    a disk again before you save gives the schedule switch back as it was; once "Not selected" is saved, the schedule
    stays off until you turn it on. Clearing the disk also drops a send that waits for its retry. The backend accepts
    an empty disk and saves it with the schedule off; **Back up now** and **Send now** then answer `no-disk` and `cloud-no-copy`.
  - Disks are listed as `free / total free`, for example `12.3 GB / 29.8 GB free`. **Refresh disks** is an outlined
    (secondary) button on the same row as the disk list (under it on a narrow card).
  - Under **Folder on the disk** the page shows, as you type, "Backups are saved to **<place>**", the place written as
    the router writes it: `<disk label>:/<folder>/`, or `<disk UUID>:/<folder>/` for a disk without a label (the router
    mounts such a disk under its UUID). While the folder name is not valid the field shows its own error instead.
  - The **Schedule (cron)** text field is only for the **Custom** choice. The quick choices fill it in themselves, and
    the plain-words reading and the next runs under them show what will run.

When something keeps "Back up now" off, the Copies tab shows one notice under the button, with a button that opens
Settings, where it is fixed:

- **No disk is chosen.** Choose a disk and save.
- **No security key is set.** Set it in the Security key card. The page reads this from the router itself, so it
  works when the backend is down.
- **The disk is not connected.** The list shows what was saved. Download and delete are off. Plug the disk in, or pick
  another one in Settings.
- **This firmware has no full backup.** The notice has no button: there is nothing to change.

When the backend is not answering, the page shows why above the tabs and polls again by itself. The Settings tab then
holds only the security key, which works without the backend:

- **Grant write access and enable the router session in Settings.** The backend is not running because the
  capability is not granted or the session is off. The link opens mndw's own Settings, not the tab.
- **The plugin is not approved yet / is disabled.** Approve or enable it in mndw's Settings.
- **The backup service is starting.** Wait.

## For plugin authors

### Routes

All routes need a session. The page calls them through `ctx.backend.fetch`. The backend also serves
`/_mndw/ready` for the daemon. Failures are `{"ok": false, "error": {"code", "field"?}}`.

| Route                     | Method | Body limit | What                                                                      |
| ------------------------- | ------ | ---------- | ------------------------------------------------------------------------- |
| `status`                  | GET    |            | settings, run state and phase, last run, next run, router zone, and the `cloud` block (settings without the secret, upload progress, a waiting retry, the last send, what was sent) |
| `disks`                   | GET    |            | USB and NVMe partitions with free space and problems                      |
| `copies`                  | GET    |            | copies, newest first, whether the disk is present, and its free space and the space a run needs; a copy sent to the cloud has `cloudAt` |
| `download?name=<file>`    | GET    |            | streams a listed copy. `Content-Disposition: attachment`, `Range` works.  |
| `settings`                | POST   | 4096       | validates and saves the settings; an empty `disk` is saved with the schedule off |
| `schedule/preview`        | POST   | 4096       | checks a cron line, returns its parsed fields, next runs and notes        |
| `run`                     | POST   | 1024       | starts a manual run and answers `202` at once, `409` if one is going      |
| `copies/delete`           | POST   | 4096       | deletes a listed copy                                                     |
| `cloud/settings`          | POST   | 4096       | validates, checks (unless `force`) and saves the cloud settings; with `check` only runs the check |
| `cloud/upload`            | POST   | 1024       | "Send now": answers `202` when a send starts                              |
| `cloud/forget`            | POST   | 1024       | erases the cloud settings, the stored secret and the send marks           |

Every route has `access: session`. Routes without a limit take no body.

The cloud routes answer in the same envelope:

- `cloud/settings` takes the cloud fields (`enabled`, `kind`, `folder`, `keepCloud`, `noDelete`, a `webdav` or `s3`
  block, and `force`). With `"check": true` it runs the same check (16-byte file, folder listing, delete; 20 seconds)
  and writes nothing: `200 {"ok": true}` (with `"warning"` when the check passed with one), or `422` with the failed
  step, as a save does. The same rules apply to the fields and to the stored secret. A password or secret key left empty keeps the stored one, but only for the same kind and the
  same scheme, host and port (S3: and bucket). It answers `200 {"ok": true, "settings": …}`, with
  `"warning": "cloud-delete-refused"` when the check passed with that note. A refused field is `400` with its `code`
  and `field` (`bad-cloud-url`, `bad-cloud-user`, `bad-cloud-password`, `bad-cloud-region`, `bad-cloud-bucket`,
  `bad-cloud-key`, `bad-cloud-folder`, `bad-keep-cloud`, `bad-cloud-kind`). A failed check is `422` with a `cloud-*`
  code and, where they apply, `step`, `remoteStatus` and `host`.
- `cloud/upload` answers `409` with `busy`, `cloud-off`, `cloud-no-copy`, `cloud-already`, or `cloud-disk-away` or `cloud-read-failed` when the disk cannot be read.
- `cloud/forget` answers `200` with the default settings.
- No answer carries the password or secret key; `settings` has `passwordSet` or `secretKeySet`.

The download is a plain link, `/api/plugins/device-backup-page/download?name=<file>`. A link needs only the session
cookie, and the browser's download manager takes over. The name must be one the plugin lists, else the answer is 404.

The page never parses cron. It sends the text to `schedule/preview`, so what it shows is what the scheduler runs.

### How it is built

- `manifest.json`: a `page` plugin with a `service` backend (protocol version 1), the capability above, the routes and
  `"packages": ["ca-bundle"]`, which mndwd installs on approval so the backend can check the cloud server's
  certificate (it reads `/opt/etc/ssl/certs/ca-certificates.crt`).
- `src/`: a Svelte 5 page. `model/` holds wire decoding and wording, `services/` the backend client and the security key
  read and write, `components/` one card per area, `BackupPage.svelte` the two tabs.
- `backend/`: a standalone Go module, `GOWORK=off`, not in the root `go.work`. It uses
  `mndw.local/rcisock` (the router session socket), `mndw.local/httpsocket`, and
  `github.com/netresearch/go-cron` v0.19.0 for cron parsing. Its MIT text is in `licenses/`.
- Packages under `backend/internal/`:

| Package    | What                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------ |
| `router`   | RCI reads and the `copy` command. Short reads and `copy` use separate socket connections.  |
| `disk`     | `show media` plus `/proc/self/mountinfo` to find the mount of each partition               |
| `folder`   | the only code that touches files on the disk; no symbolic links followed                   |
| `backup`   | one run, retention, the index of copies                                                    |
| `schedule` | the cron dialect, the next-run math, the minute scheduler                                  |
| `cloud`    | cloud settings and their checks, the uploader (retries, retention, state), the `Remote` interface |
| `cloudnet` | the shared HTTPS transport: system roots only, no proxy, no redirects, an idle watchdog    |
| `webdav`   | a `Remote` for WebDAV: folders, temporary name, size check, rename                         |
| `s3`       | a `Remote` for S3: SigV4 signing, one `PUT` with a SHA-256 hash, listing                   |
| `zone`     | the router's POSIX time zone rule as a Go time zone, without a zone database               |
| `naming`   | file names                                                                                 |
| `store`    | settings, index, run record, `cloud.json` and `cloud-state.json` as JSON files             |
| `service`, `httpapi` | joins the parts; the routes                                                      |

The router's `copy` answers are matched by `code`, not by message: `8586236` copied, `3867624` no such file (the
folder is gone, so the run looks again and sends `copy` once more), `3867684` unknown disk.

### Test it

```sh
pnpm --filter @mndw/example-device-backup-page test
cd plugins/examples/device-backup-page/backend && GOWORK=off go test ./...
```

The Go handler tests write the answers the page's tests read (`backend/testdata/wire/*.golden.json`), so the two sides
cannot drift apart. After a change to an answer, run
`GOWORK=off go test ./internal/httpapi -run TestWireGoldens -update` from `backend/`, then the page tests.

The first Go build needs `github.com/netresearch/go-cron` in the module cache. An offline machine needs one
`go mod download` in `backend/` first.

Validate the manifest with
`pnpm --filter @mndw/cli exec mndw validate ../../plugins/examples/device-backup-page`.

### What it costs on the router

- The backend binary for `mipsle` is about 9.2 MB (9,240,767 bytes, built with the plugin build's flags, stripped). The
  cloud copy (WebDAV, S3, the HTTPS transport and the uploader) adds about 0.85 MB (851,968 bytes): the same code
  before the cloud work builds to 8,388,799 bytes.
  - How it was measured: from the repository's files at the two commits, `GOWORK=off CGO_ENABLED=0 GOOS=linux
    GOARCH=mipsle GOMIPS=softfloat go build -ldflags '-s -w' ./cmd/device-backup-page` in `backend/`. These are the
    environment and flags `mndw build-backend --target mipsel` uses (`tooling/cli/src/go-backend-build.ts` and
    `go-target.ts`), with Go 1.27.4. The size is of the binary, not of the `.ipk`, which is compressed.
- Go backends on mips use about 5–6 MB of RAM. This is a figure for Go backends in general, not measured for this one,
  and not measured during a send.
- The cron library adds about 170 KB. Reading the zone from the router's rule adds about 3 KB, where an embedded zone
  database would add about 415 KB.
- The router does the TLS work for each send on its own CPU. How long a send takes on a slow router has not been
  measured here.

## Read next

- [Service backend (Go)](https://eralde.github.io/mndw/guides/service-backend)
- [Manifest guide](../../../docs/plugin-author/guides/manifest.md)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [All examples](../README.md)
