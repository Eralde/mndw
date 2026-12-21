# @mndw/cli

Command-line tools to create, validate, develop, and package mndw plugins.

## Part of mndw

mndw is a modular web dashboard for Keenetic/Netcraze routers. Everything in it is a plugin: a dashboard widget or a full page. See [the plugin author site](https://eralde.github.io/mndw/).

## Install and create a plugin

```sh
mkdir my-plugins && cd my-plugins
npm init -y
npm i -D @mndw/cli
npx mndw create my-widget
npx mndw dev my-widget --addr http://router.lan
```

Run commands from the plugins project and pass each plugin folder as an argument. The CLI installs the matching
platform `mndwd` binary automatically as an optional dependency.

## Commands

| Command | Purpose | Guide |
| --- | --- | --- |
| `create` | `npx mndw create <name>` scaffolds a widget or page. | [Project setup](https://eralde.github.io/mndw/guides/project-setup) |
| `dev` | `npx mndw dev <plugin-dir>` starts a local development session. | [Local development](https://eralde.github.io/mndw/guides/local-development) |
| `validate` | `npx mndw validate <plugin-dir>` checks manifest, entry, and locale catalogs. | [Validation and packaging](https://eralde.github.io/mndw/guides/validation-and-packaging) |
| `pack` | `npx mndw pack <plugin-dir>` builds the frontend and stages runtime files. | [Validation and packaging](https://eralde.github.io/mndw/guides/validation-and-packaging) |
| `zip` | `npx mndw zip <plugin-dir> [--target <target>]` creates an upload archive. | [Validation and packaging](https://eralde.github.io/mndw/guides/validation-and-packaging) |

## Go backends

A plugin with a Go backend needs `--target mipsel|mips|aarch64|all`, because `mndw zip` builds the backend for the
router, not for your machine. Without the flag it stops with a hint. Archives are named `<plugin>-<target>.zip`; upload
the one that matches the router. The daemon rejects an archive built for another architecture on upload.

```sh
npx mndw zip my-page --target all
```

Build with Go 1.26.2 or later. Go 1.26.0 and 1.26.1 produce `mips` and `mipsel` binaries that crash at startup on
Linux kernels before 5.0, which includes every Keenetic kernel
([golang/go#77730](https://github.com/golang/go/issues/77730)). Check with `go version`.

## Read on

See the [CLI reference](https://eralde.github.io/mndw/reference/cli), [plugin setup](https://eralde.github.io/mndw/guides/project-setup), [local development guide](https://eralde.github.io/mndw/guides/local-development), and [Changes](https://eralde.github.io/mndw/changes).
