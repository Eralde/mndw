# `<mndw-tabs>`

The container owns an internal tab list, active value, and the child elements' ARIA state.

## Examples

### Tabs and panels

```html demo
<mndw-tabs value="network">
  <mndw-tab id="general">General</mndw-tab>
  <mndw-tab id="network">Network</mndw-tab>
  <mndw-tab id="advanced">Advanced</mndw-tab>
  <mndw-tab-panel for="general">Device details and name.</mndw-tab-panel>
  <mndw-tab-panel for="network">Address and connection settings.</mndw-tab-panel>
  <mndw-tab-panel for="advanced">Additional options.</mndw-tab-panel>
</mndw-tabs>
```

### Disabled tab

```html demo
<mndw-tabs value="general">
  <mndw-tab id="general">General</mndw-tab>
  <mndw-tab id="network">Network</mndw-tab>
  <mndw-tab id="advanced" disabled>Advanced</mndw-tab>
  <mndw-tab-panel for="general">Device details.</mndw-tab-panel>
  <mndw-tab-panel for="network">Connection settings.</mndw-tab-panel>
  <mndw-tab-panel for="advanced">Additional options.</mndw-tab-panel>
</mndw-tabs>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-tabs size="sm" value="sm-week">
    <mndw-tab id="sm-day">Day</mndw-tab>
    <mndw-tab id="sm-week">Week</mndw-tab>
  </mndw-tabs>
  <mndw-tabs size="md" value="md-week">
    <mndw-tab id="md-day">Day</mndw-tab>
    <mndw-tab id="md-week">Week</mndw-tab>
  </mndw-tabs>
</div>
```

### Many tabs

When the tabs do not fit, the row scrolls and the cut edge fades out. This demo is only 20rem wide, so the right fade
and the `›` button show at once. Click `›`, use the mouse wheel over the row, or focus a tab and press the arrow keys;
after the first scroll the `‹` button and the left fade appear too.

```html demo
<mndw-tabs style="width: 20rem" value="overview">
  <mndw-tab id="overview">Overview</mndw-tab>
  <mndw-tab id="wifi">Wi-Fi</mndw-tab>
  <mndw-tab id="lan">LAN</mndw-tab>
  <mndw-tab id="wan">WAN</mndw-tab>
  <mndw-tab id="dhcp">DHCP</mndw-tab>
  <mndw-tab id="dns">DNS</mndw-tab>
  <mndw-tab id="routing">Routing</mndw-tab>
  <mndw-tab id="firewall">Firewall</mndw-tab>
  <mndw-tab id="vpn">VPN</mndw-tab>
  <mndw-tab id="usb">USB</mndw-tab>
  <mndw-tab id="logs">Logs</mndw-tab>
  <mndw-tab id="system">System</mndw-tab>
  <mndw-tab-panel for="overview">Model, firmware, and uptime.</mndw-tab-panel>
  <mndw-tab-panel for="wifi">Networks, channels, and guests.</mndw-tab-panel>
  <mndw-tab-panel for="lan">Local addresses and ports.</mndw-tab-panel>
  <mndw-tab-panel for="wan">Provider connection and failover.</mndw-tab-panel>
  <mndw-tab-panel for="dhcp">Address pool and static leases.</mndw-tab-panel>
  <mndw-tab-panel for="dns">Resolvers and local names.</mndw-tab-panel>
  <mndw-tab-panel for="routing">Static routes and metrics.</mndw-tab-panel>
  <mndw-tab-panel for="firewall">Rules and port forwarding.</mndw-tab-panel>
  <mndw-tab-panel for="vpn">Tunnels and peers.</mndw-tab-panel>
  <mndw-tab-panel for="usb">Attached drives and printers.</mndw-tab-panel>
  <mndw-tab-panel for="logs">Recent system messages.</mndw-tab-panel>
  <mndw-tab-panel for="system">Time zone, backups, and reboot.</mndw-tab-panel>
</mndw-tabs>
```

## Reference

`<mndw-tabs>` carries `value`, the active tab's `id`, `size`, and parts `tablist`, `scroll-start` and `scroll-end`.
`size` accepts `sm` or `md` and defaults to `md`; it applies to every tab in the set, and a `size` on a single
`<mndw-tab>` is not supported. The group has no role of its own; the role is on an internal wrapper around the tabs.
Tabs are view state, not form data. When tabs do not fit, the tab list scrolls horizontally on its own with its
scrollbar hidden. The selected tab stays in view after the first render and whenever selection changes, without
scrolling the page vertically, and clear of the edge fades and buttons described below.

Hidden tabs are signaled on the side where the row is cut: that edge fades out and a `‹` or `›` button appears over
it. Each side shows only while tabs are hidden there, so a row that fits shows neither, and the button at an end
disappears once that end is reached. A button scrolls the row by most of its visible width, smoothly unless the user
prefers reduced motion. The buttons are for pointer users: they are skipped by the Tab key and hidden from assistive
technology, because every tab stays reachable by the arrow keys. They are the `scroll-start` and `scroll-end` parts.
A vertical mouse wheel over the row scrolls it sideways while it can scroll that way and otherwise scrolls the page;
horizontal gestures and pinch zoom are left alone. The layout follows resizes and added or removed tabs.

`<mndw-tab>` carries a required `id` and `disabled`, with part `tab`. `<mndw-tab-panel>` carries `for`, pointing at
the tab id, receives a generated `mndw-tab-panel-N` id if none is supplied, and exposes part `panel`. The panel
points to its tab, not the reverse; a `for` on `<mndw-tab>` is invalid. The group writes roles, ARIA relationships,
and roving `tabindex`; inactive panels are hidden without being unmounted. It removes attributes it owns when a
child leaves or the group disconnects, and rewires when ids, panel targets, or child order change.

Arrow keys move focus and selection with wraparound. Home and End jump to the first and last enabled tab. Disabled
tabs are skipped. A panel without a matching tab stays hidden, a tab without an id is inert, and if panels share a
target the first in document order wins. Each malformed case is reported once. The group has no role of its own; an
internal wrapper with only tabs in its slot carries `role="tablist"`.

### Events

`mndwtabchange` (`MNDW_TAB_CHANGE_EVENT`) carries `{value: string}`, the id of the new tab. It fires when the user
changes tabs, but not when code sets `value` or when the group changes selection because the active tab was removed
or disabled.

The event does not bubble. Put its listener on `<mndw-tabs>` itself; nested tabs in a panel report to their own
element only. Keys, clicks, `input`, and `change` from panel content do not affect the tabs.

### Panel content

Every `<mndw-tab-panel>` stays mounted. To defer expensive content, conditionally render it for the active tab:

```svelte
<script lang="ts">
import NetworkSettings from './NetworkSettings.svelte';
import type {MndwTabChangeDetail} from '@mndw/ui';

let tab = $state('network');

function handleTabChange(event: CustomEvent<MndwTabChangeDetail>): void {
  tab = event.detail.value;
}
</script>

<mndw-tabs value={tab} onmndwtabchange={handleTabChange}>
  <mndw-tab id="general">General</mndw-tab>
  <mndw-tab id="network">Network</mndw-tab>
  <mndw-tab-panel for="general">General settings</mndw-tab-panel>
  <mndw-tab-panel for="network">
    {#if tab === 'network'}
      <NetworkSettings />
    {/if}
  </mndw-tab-panel>
</mndw-tabs>
```

Content measured while its panel is hidden has a 0×0 size. Measure it after the tab is shown.

## ARIA

ARIA lives on the host of each tab and panel. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-describedby`, `aria-keyshortcuts`, `aria-roledescription` and other `aria-*` you set on a `<mndw-tab>` or `<mndw-tab-panel>` | Work on that host. |
| On a tab: `role`, `aria-selected`, `aria-controls`, `aria-disabled`, `tabindex` | Owned: written by `<mndw-tabs>`. |
| On a panel: `role`, `aria-labelledby`, `hidden` | Owned: written by `<mndw-tabs>`. |

`<mndw-tabs>` itself carries no role; its tab list is inside the shadow root.
