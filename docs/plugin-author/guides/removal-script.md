# Removal script

mndw deletes a plugin's files and data. It does not undo what the plugin changed on the device: a WireGuard interface,
a firewall rule, a schedule. A removal script is a program in your plugin that mndw runs once when the person deletes
the plugin, so the plugin can undo those changes itself.

## Read this first

- **The script runs as root, and mndw does not limit what it deletes.** A wrong path or empty variable in `rm` can
  remove unrelated files. mndw deletes the plugin's files and data itself, so `rm` is rarely needed.
- **Undo only what the plugin created, and wrote down.** Remove exactly the names in its note. A name that existed
  before the plugin created its thing is not the plugin's, however it looks: check that it is free before you create
  it, and stop when you cannot tell. Where the device allows it, put a mark on what you create and check it before you
  remove.
- **Do not stop or restart mndw from the script.** The script is cut off with mndw, and nobody starts mndwd again.
- **A script that was cut off is normally not run again, but a second run is possible after an interrupted
  `mndw-cleanup`.** Do the important part first, and make each step harmless when part of it is already done.

## Script or shutdown hook

A service backend can undo its changes in its own shutdown hook (`remove`): see the
[Go](/guides/service-backend#shutdown-restart-and-failure-states), [Lua](/guides/lua-backend#shutdown),
[Nim](/guides/nim-backend#shutdown) and [C++](/guides/cpp-backend#shutdown) guides. It runs inside the backend, with
its own data and RCI access. The hook is enough only if it is acceptable that nothing is undone while the plugin is off,
crashed or blocked. Otherwise ship a script; an `exec` backend or a plugin with no backend has no hook. If you ship a
script, do the device cleanup there and use the hook only to save state. If you do both, remove each entry as you undo
it.

## Declare it

Add `removeCommand` to the manifest's `backend`: a path under `backend/`, like a route's `command`, to a file with a `#!`
line or a program built for the device. It sits beside the routes, or alone:

```json
{"backend": {"kind": "exec", "removeCommand": "backend/remove.sh"}}
```

A plugin with no other backend declares only this, with no `routes`. It then counts as a plugin with a backend: the
person must approve it, and the approval dialog names the script. An update that adds the script or changes its file
name needs approval again. New content in the same file is shown only as a changed backend program.

**Version.** mndw 0.9 is the first version that knows `removeCommand`. mndw 0.8 and older refuse the plugin
(`backend contains unknown field "removeCommand"`), and so does the 0.8 CLI, in other words. A plugin that must install
on 0.8 cannot declare it.

## When it runs

It runs when the person deletes the plugin and leaves **Delete this plugin's data on the device** checked, whether the
plugin is enabled, disabled, crashed or blocked, and whether it has a backend or not. The delete dialog says so before.

It does not run:

- when the box is unchecked: the data and the device settings both stay;
- for a plugin that was never approved, because its code never ran;
- on an update, an upload that replaces the plugin, disable, restart or deny;
- when an earlier delete already started it: a second try skips it, and a cut-off script counts as failed;
- when `exec` calls of the plugin are still running after mndw waited for them (this counts as failed).

`opkg remove mndw` alone runs no plugin script.

**Order.** mndw stops the plugin's backend (it hears `remove` and has time to finish), runs the script, then deletes
the plugin's files, backups, data and stored settings, and last the packages the person chose to remove. So the script
still finds its folder, its data and its packages.

## How it runs

The same script runs in two situations: from the delete in the dashboard, where mndwd is running and starts it after
the backend has stopped, and from `mndw-cleanup`, which stops the mndw service first and runs each approved plugin's
script before it removes mndw's data (see [Uninstall](/install#uninstall)). So the script must not count on mndwd: no
requests to mndw, no route of your own backend, no `mndw.*` API. `/bin/ndmc` belongs to the firmware and works in both.

- **Start:** as root, in the plugin's folder, with no arguments and empty standard input. The environment holds
  `MNDW_PLUGIN_ID`, `MNDW_PLUGIN_DIR`, `MNDW_PLUGIN_DATA_DIR` and `MNDW_PLUGIN_RUNTIME_DIR`, and a `PATH` with
  Entware's directories only, so a firmware tool needs its absolute path. There is no RCI session and no credentials.
- **Time:** 20 seconds, then `TERM` to the script's process group and `KILL` 2 seconds later. No background work.
- **Failure:** a status other than 0, a signal, a file that cannot start, or the 20 seconds running out. It never
  stops the delete. The dashboard then warns that the plugin may not have undone all its device settings;
  `mndw-cleanup` prints a line such as `cleanup script of plugin demo failed` and ends with status 2. A script that
  succeeds shows nothing, so exit 0 only when the work is done.
- **Output:** standard output and standard error go to the mndwd log, followed by a line with the result and the time.
  Only the last 64 lines or 4,096 bytes are kept, and mndw hides some secrets as in
  [backend logs](/guides/backend-logs#what-is-hidden); write none. The person does not see it in the dashboard, and
  `mndw-cleanup` removes its log with the other mndw files.

## Example

A plugin creates a WireGuard interface with `/bin/ndmc`. Both scripts rely on one fact: `show interface` for a name
ends with 0 when the interface exists and with 123 when there is none. Any other code means that the script cannot
tell.

The creating command checks that the name is free and writes the note **before** it creates the interface: an interface
without a note is never removed. It gives the interface a description with the plugin's mark, `mndw-hello-widget`,
right after it creates it, then saves the configuration, because an interface that a restart takes away leaves a note
behind. After an error it deletes the note only when the device says that there is no such interface.

```sh
#!/bin/sh
set -u

name=Wireguard5
mark=mndw-hello-widget
note="$MNDW_PLUGIN_DATA_DIR/created-interface"

# The note holds one name. Another name in it is an interface that still has to be removed.
if [ -s "$note" ] && [ "$(cat "$note")" != "$name" ]; then
  echo "the note already holds another interface" >&2; exit 1
fi

/bin/ndmc -c "show interface $name" >/dev/null
[ $? -eq 123 ] || { echo "$name exists, or the device cannot say" >&2; exit 1; }

printf '%s\n' "$name" > "$note" || exit 1

/bin/ndmc -c "interface $name" >&2 &&
  /bin/ndmc -c "interface $name description $mark" >&2 &&
  /bin/ndmc -c "system configuration save" >&2 || {
  # An error does not prove that nothing was created: ask before the note goes.
  /bin/ndmc -c "show interface $name" >/dev/null
  [ $? -eq 123 ] && rm -f "$note"
  exit 1
}

printf 'Content-Type: application/json\r\n\r\n{"created":"%s"}\n' "$name"
```

The removal script keeps the output of `show interface` and removes the interface only when its description has the
plugin's mark. It saves the configuration; without the save, the removal may not last.

```sh
#!/bin/sh
set -u

note="$MNDW_PLUGIN_DATA_DIR/created-interface"

# Nothing was written down, so the plugin created nothing.
[ -f "$note" ] || exit 0

name=$(cat "$note")

# The name goes to the device as part of a command: an empty or odd one is refused.
case $name in
  ''|*[!A-Za-z0-9]*) echo "the note is empty or holds an odd name: $name" >&2; exit 1 ;;
esac

out=$(/bin/ndmc -c "show interface $name")
case $? in
  123) ;; # Already gone. Save anyway: an earlier run may have been cut off before its save.
  0)
    printf '%s\n' "$out" | grep -qx " *description: mndw-hello-widget" ||
      { echo "$name has no plugin mark: check it on the device" >&2; exit 1; }
    /bin/ndmc -c "no interface $name" || { echo "could not remove $name" >&2; exit 1; }
    ;;
  *) echo "cannot tell whether $name exists" >&2; exit 1 ;;
esac

/bin/ndmc -c "system configuration save" || { echo "could not save the configuration" >&2; exit 1; }
```

An interface that is already gone is not a failure: the script only saves and ends with 0. An interface that the person
made under the same name has no mark and stays; if the creation was cut off between the interface and its mark, or the
person changed the description, the script leaves it and exits with 1, so the person is told to check.

Try it on a test device: create the thing, delete the plugin with its data, and look at the device and at the mndwd log.

## Warnings of the CLI

`mndw validate`, `mndw pack` and `mndw zip` warn about two things in a shell removal script (`#!` names `sh`, `ash` or
`bash`). They never fail the command or change the archive. A missing file, or one that is neither a script with `#!`
nor a program built for the device, is an error, not a warning. Each line is read alone: a command built in a variable
or run through `sh -c '...'` is missed, and text that only looks like a command can be reported.

- **A recursive `rm`.** Remove it, and delete only the exact path from the note, after the checks of the example.
- **`set -u` is not turned on.** Put it at the top, or use `#!/bin/sh -u`, and check a value that may be empty.

A compiled program is not checked: apply the same rules by hand.
