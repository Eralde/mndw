<script lang="ts">
import {onMount} from 'svelte';
import type {Snippet} from 'svelte';

export interface PageFrameHeaderParts {
  header: HTMLElement;
  title: HTMLHeadingElement;
  afterTitle: HTMLElement;
  end: HTMLElement;
}

interface Props {
  title: string;
  frame?: boolean;
  focusOnMount?: boolean;
  children?: Snippet;
  onHeader?: (parts: PageFrameHeaderParts) => void;
}

let {title, frame = true, focusOnMount = false, children, onHeader}: Props = $props();
let headerElement: HTMLElement;
let titleElement: HTMLHeadingElement;
let afterTitleElement: HTMLElement;
let endElement: HTMLElement;

export function focusTitle(): void {
  titleElement?.focus({preventScroll: true});
}

onMount(() => {
  onHeader?.({header: headerElement, title: titleElement, afterTitle: afterTitleElement, end: endElement});

  if (focusOnMount) {
    focusTitle();
  }
});
</script>

<div
  class="mndw-page-frame"
  class:mndw-page-frame--bare={!frame}
>
  <header
    class="mndw-page-frame__header"
    class:mndw-visually-hidden={!frame}
    bind:this={headerElement}
  >
    <div class="mndw-page-frame__lead">
      <h1
        class="mndw-page-frame__title"
        tabindex="-1"
        bind:this={titleElement}
      >
        {title}
      </h1>
      <div
        class="mndw-page-frame__after-title"
        bind:this={afterTitleElement}
      >
      </div>
    </div>
    <div
      class="mndw-page-frame__end"
      bind:this={endElement}
    >
    </div>
  </header>
  <div class="mndw-page-frame__body">
    {#if children}
      {@render children()}
    {/if}
  </div>
</div>
