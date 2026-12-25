# Example plugins

Uploadable examples still maintained in this repository, in reading order
from simplest to most involved. The `ping-widget`, `device-traffic-widget`,
`iperf-widget`, `smart-page`, and `device-backup` examples live in
[mndw-examples](https://github.com/Eralde/mndw-examples); their archives are
on its [release page](https://github.com/Eralde/mndw-examples/releases).

- [ping-widget](https://github.com/Eralde/mndw-examples/tree/master/plugins/ping-widget): a Go service backend,
  polling, persisted ping samples, and host management actions.
- [device-traffic-widget](https://github.com/Eralde/mndw-examples/tree/master/plugins/device-traffic-widget): RCI
  traffic charts, refresh loops, instance storage, and modal settings.
- [iperf-widget](https://github.com/Eralde/mndw-examples/tree/master/plugins/iperf-widget): a WebSocket speed test,
  a Go service wrapping `iperf3`, responsive layouts, and history.
- [smart-page](https://github.com/Eralde/mndw-examples/tree/master/plugins/smart-page): S.M.A.R.T. disk discovery;
  it needs Entware `smartmontools` on the router.
- [device-backup](https://github.com/Eralde/mndw-examples/tree/master/plugins/device-backup): a page with a dashboard
  tile and a Go service backend; it saves the device's full backup to a disk on a schedule and can send copies to
  WebDAV or S3.

1. [hello-widget](./hello-widget/README.md): the smallest widget. Svelte, a
   shell `exec` backend, typed `ctx.backend.call`, and `BackendError` states.
2. [demo-page](./demo-page/README.md): a page plugin with `ctx.device.info`,
   instance storage, a host ticker, and locale re-rendering.
3. [backend-echo](./backend-echo/README.md): vanilla TypeScript and a CGI
   reflector. Raw `ctx.backend.fetch`, GET and POST, and custom headers.
4. [rci-device-name-widget](./rci-device-name-widget/README.md): direct RCI
   reads and validated writes, read-after-write, overlay confirm, and toast.
5. [traceroute-widget](./traceroute-widget/README.md): streaming hop results,
   run slots, a contract check script, and a fake `traceroute`.
6. [traceroute-widget-cpp](./traceroute-widget-cpp/): the same traceroute tile
    with a C++ backend built with Zig.
7. [traceroute-widget-lua](./traceroute-widget-lua/): the same traceroute tile
    with a Lua backend that needs no build step.
8. [traceroute-widget-nim](./traceroute-widget-nim/): the same traceroute tile
    with a Nim backend built with Zig.
9. [tile-size-widget](./tile-size-widget/README.md): a widget that shows more or
   less as its tile grows or shrinks. `ctx.tile.size`, the `mndw-tile`
   container query and the `data-mndw-tile-*` attributes.

## Vue and Angular

```sh
npx mndw create my-vue-widget --framework vue
npx mndw create my-angular-widget --framework angular
```

The built-in plugins are larger, production examples:

- Vue: [clients-widget](../builtin/clients-widget/) (client table),
  [device-info-widget](../builtin/device-info-widget/) (telemetry and charts),
  and [temperature-widget](../builtin/temperature-widget/) (temperature ranges).
- Angular: [tx-rx-chart-widget](../builtin/tx-rx-chart-widget/) (RRD chart) and
  [mws-page](../builtin/mws-page/) (persistent service, RCI, and telemetry).

See [project setup](../../docs/plugin-author/guides/project-setup.md) and
[plugin anatomy](../../docs/plugin-author/guides/plugin-anatomy.md).
