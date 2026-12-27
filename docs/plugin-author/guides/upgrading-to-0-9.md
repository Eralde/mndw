---
prev:
  text: 'Upgrading 0.7 → 0.8'
  link: /guides/upgrading-to-0-8
next: false
---

# Upgrading to 0.9

Version 0.9 adds a content security policy: the browser now refuses to run script code that does not come from mndw
itself. A plugin that uses `eval`, loads a script from another site or sets an `onclick="…"` attribute stops working.
An Angular plugin that bundles an Angular library other than the shared ones must be packed again.

Upgrade one version at a time and follow these guides in order: skipping a version may not work.

The breaking changes are:

- [Update the package ranges](#update-package-ranges).
- [Pack an Angular plugin again](#pack-an-angular-plugin-again).
- [Remove code that the policy blocks](#remove-code-that-the-policy-blocks).

## Update package ranges

Change `@mndw/sdk`, `@mndw/ui` and `@mndw/cli` to `^0.9.0`, together with the UI adapter you use:

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.8.0",
    "@mndw/ui": "^0.8.0"
  },
  "devDependencies": {
    "@mndw/cli": "^0.8.0"
  }
}
```

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.9.0",
    "@mndw/ui": "^0.9.0"
  },
  "devDependencies": {
    "@mndw/cli": "^0.9.0"
  }
}
```

Then reinstall and rebuild. The package versioning guide explains how 0.x package ranges work.

## Pack an Angular plugin again

Pack an Angular plugin again with the 0.9 CLI if it bundles `@angular/forms`, `@mndw/ui-angular` or another Angular
library.

Angular's npm packages are only partly compiled. Until 0.9, `mndw pack` left them that way, and the browser finished
the work when the plugin loaded, by building functions from strings. The new policy refuses that, so such a plugin
fails to load. The 0.9 CLI finishes the compilation at build time:

```sh
npx mndw zip my-plugin
```

Upload the new archive. An archive that was packed with an older CLI keeps failing on mndw 0.9, so a plugin you
published before 0.9 needs a new release. The Angular code that your own plugin writes needs no
change, and neither does a plugin that bundles no Angular library: the plugin's own code is compiled already.

## Remove code that the policy blocks

These stop working in 0.9:

- `eval(…)`, `new Function(…)` and `setTimeout('code', …)`, in the plugin or in a package it bundles;
- a script from another site, as `import 'https://…'` or a `<script src="https://…">`;
- inline event handlers (`onclick="…"`) and `javascript:` addresses;
- an inline `<script>` that the plugin adds.

`mndw validate`, `mndw pack` and `mndw zip` find only three things: `eval(…)`, `new Function(…)` and an `import` from an
`http://` or `https://` address, in the plugin or in a package it bundles. They do not find `setTimeout('code', …)`, a
`<script src="https://…">`, inline handlers or an inline `<script>`, so a clean run does not prove the plugin is free
of them. The warning names the file or the package and never fails the command. The [content security policy guide](/guides/content-security-policy) has the full list, what
is only reported and not blocked, and a replacement for each case. The usual ones:

| Before | After |
| --- | --- |
| `d3.csvParse(text)` | `d3.csvParseRows(text)`, then name the columns yourself. |
| `button.setAttribute('onclick', 'run()')` | `button.addEventListener('click', run)` |
| `import 'https://cdn.example.com/lib.js'` | Install the package from npm and import it; `mndw pack` bundles it. |

A plugin that runs such code while it loads shows "This plugin runs code that mndw blocks for security. Update the
plugin or contact its author." in its tile or page. In other cases, such as an inline handler or a later `eval`, the
plugin only misbehaves: look in the browser console or in the diagnostics file.

## When a plugin breaks

If a plugin you need breaks after the upgrade and its author has no new version yet, add this line to
`/opt/etc/mndw.conf` on the device:

```sh
MNDW_CSP=report
```

Then restart mndw:

```sh
/opt/etc/init.d/S70mndwd restart
```

With `report`, the browser blocks no script. It only reports what it would have blocked, to the console and to the
diagnostics file, so the plugin works as before and you can show the author what has to change. Use `report`, not
`off`:

- `report` keeps the protection against other sites showing mndw inside a frame. `off` removes every header that mndw
  adds, so any site can then put the dashboard in a frame and draw over it.
- With `off`, the list of violations in the diagnostics file stays empty (the file still has its other sections), and
  you lose the list of what needs fixing.

`off` is for one case: you show mndw inside another dashboard on purpose. The setting is read when mndw starts, and
mndw writes a line to its log at start when the mode is not the default. Remove the line from `/opt/etc/mndw.conf` and
restart when the plugin is fixed. The [install guide](/install#browser-script-blocking) has the same steps for the
device owner.

The dashboard needs Chrome or Edge 97, Firefox 108 or Safari 16.4. On an older browser, update the browser: older Chrome
and Edge, Firefox before 108 and Safari before 16.4 cannot start the dashboard in any mode. `report` helps only with
Chrome or Edge 89 to 96, which start it but refuse the login while scripts are blocked.
