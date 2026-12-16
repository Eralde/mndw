# @mndw/ui-svelte

Svelte table cell adapters for mndw UI.

## Part of mndw

mndw is a modular web dashboard for Keenetic/Netcraze routers. Everything in it is a plugin: a dashboard widget or a full page. See [the plugin author site](https://eralde.github.io/mndw/).

## Install

`mndw create` adds this adapter to `dependencies` for Svelte plugins. To add it by hand, install it in the plugin project; peer dependency: `svelte >=5.29.0` (for `{@attach}`).

```sh
npm i @mndw/ui-svelte
```

## Use

`svelteCell<Row, Value>()(Component)` adapts framework components or templates to the table cell lifecycle:

```ts
import {svelteCell} from '@mndw/ui-svelte';
import NameCell from './NameCell.svelte';

const renderer = svelteCell<Row, string>()(NameCell);
```

`scrollbar(options?)` draws the shared mndw scrollbar on an element you own:

```svelte
<script lang="ts">
  import {scrollbar} from '@mndw/ui-svelte';
</script>

<nav class="menu" {@attach scrollbar({overscroll: 'contain'})}>...</nav>
```

## Read on

See the [table adapter guide](https://eralde.github.io/mndw/guides/ui-components#table-cells-svelte) and [UI components overview](https://eralde.github.io/mndw/ui/).
