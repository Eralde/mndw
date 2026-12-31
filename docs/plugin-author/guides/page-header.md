# Page header

Page plugins normally render inside a host-owned frame. The host draws one `h1` from the localized manifest label and
puts your plugin content below it. Use `ctx.page` to change the title or add header controls; do not draw another page
title in the plugin body. For dashboard widget headers, see the [tile header guide](/guides/tile-header).

If one plugin build must also run on mndw 0.7, check `'page' in ctx` before using `ctx.page`; on 0.7, put the title
and controls in the page body.

## Set the page title

Call `ctx.page.setTitle()` from a page context to set the header title and browser tab title. The sidebar keeps the
manifest label. Passing an empty string restores that label. Update the title again when your plugin's locale changes.

```ts
if (ctx.kind === 'page') {
  ctx.page.setTitle(ctx.i18n.t('page.title'));
}
```

## Add actions

Call `ctx.page.setActions()` with actions in display order. The host draws them at the right edge of the page header.
Each action needs a stable `id`, a translated `label`, and an `onClick` handler. Its optional `icon` draws an icon; when
you leave it out, the host draws a text button. With an icon, the label is hidden by default. Set `showLabel: true` to
show it after the icon, or `showLabel: false` to keep an icon-only button. A hidden label is still the accessible name,
tooltip, and menu text. Setting `showLabel: false` without an icon throws.

At viewport widths of 720px or less, page-header actions with icons show only their icon, even when `showLabel: true`;
their labels stay accessible and appear in tooltips and the `⋯` menu. Actions without icons keep their text.

Set `danger: true` for a destructive action. The host uses the danger color both inline and in the overflow menu. A
danger action cannot also be a toggle. Set `pressed` for a toggle and `disabled: true` to disable a button. `onClick`
receives `{anchor}`: the button itself, or the `⋯` button when the action is in the menu. Use that anchor for a popover.

When actions do not fit, the host moves them into the `⋯` menu, starting with the last action. Text labels use more
width, so they can cause actions to move into the menu sooner. A later `setActions()` call replaces the whole list;
`setActions([])` clears it. Keep IDs stable for actions that stay so keyboard focus can follow their buttons. If a
focused action moves into the menu, the host moves focus to the `⋯` button.

```ts
if (ctx.kind === 'page') {
  ctx.page.setActions([
    {
      id: 'refresh',
      icon: 'refresh-cw',
      label: ctx.i18n.t('action.refresh'),
      showLabel: true,
      onClick: (): void => {},
    },
    {
      id: 'delete',
      label: ctx.i18n.t('action.delete'),
      danger: true,
      onClick: (): void => {},
    },
  ]);
}
```

## Render in a header slot

Use `ctx.page.useHeaderSlot()` when a header needs framework markup that the host cannot draw as an action. Its default
placement is `'end'`, at the right edge. Pass `'after-title'` to place markup just after the `h1`. Each placement
returns the same element for one mount. The first `setActions()` call selects action mode for the right edge, even with
`[]`; the first `useHeaderSlot('end')` call selects slot mode. Those modes cannot be mixed in one mount. An
`'after-title'` slot can sit beside either one.

A `.mndw-badge` in the `'after-title'` slot stands on the baseline of the title, and in a narrow header (under 34rem,
the width of the header and not of the screen) it gets a line of its own under the title, whatever its text. Until the
state is known, draw an invisible placeholder badge (`.mndw-badge.mndw-badge--plain` with a non-breaking space and
`aria-hidden="true"`) so the line is there from the start and the page does not move when the status arrives.

Render your component into the slot with your framework and tear down that framework root from the plugin instance's
`unmount()`. The host detaches slots when the context ends but leaves their contents in place for your teardown. For
plain DOM, remove the elements you added:

```ts
import type {PluginContext, PluginInstance} from '@mndw/sdk';

export function mountHeader(ctx: PluginContext): PluginInstance {
  const status = document.createElement('mndw-status-dot');

  status.setAttribute('state', 'success');
  status.setAttribute('label', ctx.i18n.t('status.connected'));

  const help = document.createElement('mndw-button');

  help.setAttribute('type', 'button');

  help.textContent = ctx.i18n.t('action.help');

  if (ctx.kind === 'page' && ctx.page.frame) {
    const afterTitle = ctx.page.useHeaderSlot('after-title');
    const end = ctx.page.useHeaderSlot();

    afterTitle.append(status);
    end.append(help);
  }

  return {
    unmount(): void {
      status.remove();
      help.remove();
    },
  };
}
```

## Disable the visible frame

`frame` defaults to `true`. Set it to `false` when your plugin draws its own full-page layout and needs the body to use
the page area without a visible host header:

```json
{
  "type": "page",
  "route": "/custom-layout",
  "frame": false
}
```

The host keeps a visually hidden `h1` so screen readers still get the page title, and it keeps document title and page
focus behavior. `ctx.page.frame` is `false` when this manifest field is disabled; check it when one code path supports
both layouts. `setActions()` and `useHeaderSlot()` throw when the visible frame is disabled. See the
[manifest guide](/guides/manifest#page-frame) for the page manifest fields.

## Page focus

When in-app navigation enters a page plugin, the host moves focus to its `h1` unless an overlay already owns focus. It
does not move focus on the first load or a reload. Navigation within the same page plugin, such as a child route, query,
or hash change, also leaves focus in place. The `h1` is visually hidden when `frame` is `false`, but remains the host's
focus target. Start your own headings at `h2` and avoid moving focus from plugin mount code.

## Test page behavior

`createTestPluginContext({kind: 'page'})` records calls to `setTitle()` and `setActions()`, runs actions with
`fixture.page.click(id)`, and exposes the latest actions. Use a separate fixture for an end slot because one mount
cannot use both actions and an end slot:

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext({kind: 'page'});

if (fixture.context.kind !== 'page') {
  throw new Error('Expected a page context.');
}

let refreshed = false;

fixture.context.page.setTitle('Status');
fixture.context.page.setActions([
  {
    id: 'refresh',
    label: 'Refresh',
    onClick: (): void => {
      refreshed = true;
    },
  },
]);
fixture.page.click('refresh');

if (!refreshed || fixture.page.titles.at(-1) !== 'Status' || fixture.page.actions[0]?.id !== 'refresh') {
  throw new Error('Page title or action failed.');
}

fixture.unmount();
```

For a header slot, check the fixture's recorded slot and its removal on unmount:

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext({kind: 'page'});

if (fixture.context.kind !== 'page') {
  throw new Error('Expected a page context.');
}

const slot = fixture.context.page.useHeaderSlot('after-title');

slot.append(document.createElement('span'));
fixture.unmount();

if (fixture.page.slots.afterTitle !== slot || slot.isConnected) {
  throw new Error('The fixture did not remove the page header slot.');
}
```

Use `createTestPluginContext({kind: 'page', frame: false})` to test a page without the visible frame.
