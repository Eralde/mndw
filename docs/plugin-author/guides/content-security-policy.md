# Content security policy

From 0.9, `mndwd` sends a content security policy with every answer. The browser then refuses to run script code that
does not come from mndw itself. This guide lists what is refused, what is only reported, how to find a violation and
what to write instead.

The reason is the plugin trust model. A plugin runs in the dashboard page, with the user's session. Without the policy,
an injected script, a script loaded from another site or a string that reaches `eval` runs with the same rights as the
plugin. The policy closes those ways in. It does not make a plugin safe to install: the page can still ask the device
for anything the plugin's code asks for, and a plugin backend still runs on the device.

## What is blocked

A blocked action does not run. The browser writes a message to the console and the page goes on.

| Do not | Why it fails | Write instead |
| --- | --- | --- |
| `eval(code)`, `new Function(code)`, `setTimeout('code', 100)` | Code built from a string is refused. | A function: `setTimeout(() => run(), 100)`. |
| `onclick="run()"` and other `on…=` attributes, `href="javascript:…"` | Inline event handlers and `javascript:` addresses are inline script. | `element.addEventListener('click', run)`. |
| `<script>…</script>` with code inside, added to the page | Inline script is refused unless it is one of mndw's own two. | Put the code in the plugin bundle. |
| A script from a `blob:` or `data:` address | Only scripts from the dashboard's own address are allowed. | Put the code in the plugin bundle. |
| `import 'https://cdn.example.com/lib.js'`, `<script src="https://…">` | Scripts from other sites are refused, also when a script loads them later. | Install the package and bundle it into the plugin. |
| A worker from another site or a `data:` address | Workers may start from the dashboard's own address or from a `blob:` address. | Bundle the worker with the plugin. |
| `<base href>` | `<base>` is refused, so a plugin cannot change where the page's relative addresses go. | Write full paths. |
| `<object>`, `<embed>` | Plug-ins are refused. | Use `<img>`, `<video>` or `<audio>`. |
| `<form action="https://other.example">` | A form may only send to the dashboard's own address. | Send the data with `fetch()`. |

WebAssembly is allowed: the host itself needs it to log in.

A plugin that fails while it loads, for example because a library it bundles calls `eval` at import time, shows
"This plugin runs code that mndw blocks for security. Update the plugin or contact its author." in its tile or page,
under the usual "failed to load" line. A plugin that calls `eval` later, after it opened, keeps showing its page; only
that call fails. A blocked import from another site looks like an ordinary load error: the browser does not say that
the policy refused it.

## What is only reported

These are not blocked. The browser still writes them to the console, and the host keeps them for the diagnostics file:

- requests from the page to another site: `fetch()`, XHR and WebSocket; also `fetch()` of a `blob:` or `data:` address,
  though nothing leaves the page then;
- images and media from another site (an address that is not `data:` or `blob:`), and fonts from another site or from
  a `blob:` address;
- a stylesheet from another site, and `<iframe>` pages from another site.

Inline styles, `style="…"` attributes and `<style>` elements are allowed and not reported. Every library that sets
styles from script keeps working.

A plugin that reaches another site from the page is worth a second look even though nothing blocks it: that request
leaves the user's network with whatever the plugin put in it. Ask the device, or the plugin's own backend, instead.

## Find a violation

**In the console.** Open the browser's developer tools, Console. In Chrome, a blocked `eval` reads like `Evaluating a
string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval' is not an allowed
source of script …` and ends with `The action has been blocked.`; a reported one ends with `The policy is report-only,
so the violation has been logged but no further action has been taken.` The wording differs by browser and version:
search the console for `Content Security Policy`. The line names the file and the line number.

**In the diagnostics file.** Open the plugin that misbehaves first, do what breaks it, and then open
**Settings → Diagnostics → Download diagnostics** without reloading the page. The last section of the file is
`browser content security policy violations`:

```json
{
  "violations": [
    {
      "disposition": "enforce",
      "directive": "script-src-elem",
      "blocked": "https://cdn.example.com",
      "source": "/user-plugins/hello-widget/index.js",
      "line": 1,
      "plugin": "hello-widget",
      "count": 3,
      "firstSeen": "2026-12-26T09:41:07.512Z"
    }
  ],
  "dropped": 0
}
```

- `disposition` is `enforce` when the action was blocked and `report` when it only was reported.
- `directive` says which rule the browser applied: usually `script-src-elem` for a script element (a file or inline
  code), `script-src-attr` for an `on…=` attribute, `script-src` for `eval`, `connect-src` for a request and
  `img-src` for an image.
- `blocked` is `eval`, `inline`, `wasm-eval`, a path on the dashboard's own address, or only the origin of another site.
  The rest of another site's address is dropped, because it can hold a secret.
- `plugin` is the plugin that the failing file belongs to, when it is known.
- A repeat adds to `count`. The list keeps 50 different violations; `dropped` counts the rest.

The section is printed when nothing was reported too, so an empty list means the page saw nothing. The list lives in
the open page: a reload clears it, and violations that happen before the host starts, or inside a worker, are not in
it. If login itself is blocked, the diagnostics page cannot be opened, and only the console shows the reason.

**Before you upload.** `mndw pack`, `mndw zip` and `mndw validate` warn about an import from an `http(s)://` address
and about `eval` or `new Function` in the plugin or in a package it bundles. The warning names the file or the package.
It never fails the command, and it cannot see code that is built at run time.

```text
Warning: src/index.ts imports https://cdn.example.com/lib.js: mndw blocks scripts from other sites. Install the package and bundle it.
Warning: some-library uses eval or new Function: mndw blocks it in the browser. If the plugin runs this code, it will fail.
```

A warning for a package is not always a problem: the package may carry the call in a path your plugin never runs.
Check what the plugin calls.

## Replacements

### Templates

A framework that compiles a template from a string at run time needs `eval`. Compile at build time instead. Svelte
and Angular plugins already are: `mndw pack` compiles them. For Vue, the shared Vue has no template compiler, so a
`template: '<div>…</div>'` string does not work, with or without the policy; write single-file components or render
functions.

An Angular plugin that bundles `@angular/forms`, `@mndw/ui-angular` or another Angular library must be packed again
with the 0.9 CLI. Older packs leave those libraries partly compiled, and the browser finishes them with `new Function`.
[Upgrading to 0.9](/guides/upgrading-to-0-9) has the steps.

### CSV in d3

`d3.csvParse`, `d3.tsvParse`, `d3.dsvFormat(…).parse` and the loaders `d3.csv()`, `d3.tsv()` and `d3.dsv()` build a row
parser with `new Function`. The row functions do not. To replace a loader, `fetch()` the text and parse it:

```js
import * as d3 from 'd3';

const text = 'name,speed\neth0,1000\neth1,100\n';
const [header = [], ...rows] = d3.csvParseRows(text);
const records = rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index]])));

console.info(records);
```

### Inline handlers

```html
<button id="refresh">Refresh</button>
```

```ts
const button = document.getElementById('refresh');

button?.addEventListener('click', () => {
  console.info('refresh');
});
```

Remove the listener when the plugin is destroyed, or pass an `AbortSignal` to `addEventListener` and abort it then.

### Workers

A packed worker loads under the policy. `mndw pack` writes the worker file beside the plugin and starts it from the
dashboard's own address, which `worker-src 'self'` allows for `Worker` and `SharedWorker`. Every packed worker is an
ES module bundle: a module worker starts it, while a classic worker starts it only if the code is valid classic script
(no `export const …`, `import.meta` or top-level `await`). Code inside the worker is under the same policy as the page,
so `eval`, `new Function` and scripts from other sites fail there too.

A worker from another site or a `data:` address does not load. A `blob:` worker loads when the plugin creates the blob
itself. A worker started by another worker is not packed: `mndw pack` warns and only the outer worker is in the
archive. `mndw pack` also warns when it cannot read the worker address (for example `new Worker(url)` or
`new URL(name, import.meta.url)`) and leaves the worker file out of the archive: its plain file address then answers
404 on the device. Write the literal address as
`new Worker(new URL('./worker.ts', import.meta.url), {type: 'module'})` so it is packed.

### A script from a CDN

Install the package from npm and import it. `mndw pack` bundles it into the plugin, so the device does not need the
internet and the file cannot change under you.

```sh
npm install date-fns
```

```js
import {format} from 'date-fns';

console.info(format(new Date(0), 'yyyy-MM-dd'));
```

### A page that a plugin backend serves

The policy covers every answer from `mndwd`, including answers of plugin backends. An HTML page that a backend sends
and that has inline scripts or `on…=` attributes is blocked.

First, ask if the page has to be a page: a plugin's own frontend is the normal place for HTML. If the backend must
send the page, move its script into a file that the backend serves from the same address, or send your own policy with
the answer:

```text
Content-Security-Policy: default-src 'self'; script-src 'self' 'sha256-<hash of the inline script>'
```

An answer that has its own `Content-Security-Policy` keeps it; `mndwd` adds neither of its headers then. A Go service
backend sets it like any response header. The browser applies your policy, not mndw's, so it has to hold the rules you
want, `frame-ancestors 'self'` included.

## Dev server

`mndw dev` serves the host with the same policy, so a violation shows while you work. The page may be opened as
`localhost` or as `127.0.0.1`; both are allowed. There is no switch to turn the policy off in `mndw dev`.

## If a plugin you do not control breaks

Use `MNDW_CSP=report`, not `off`. [Upgrading to 0.9](/guides/upgrading-to-0-9#when-a-plugin-breaks) explains the
difference.
