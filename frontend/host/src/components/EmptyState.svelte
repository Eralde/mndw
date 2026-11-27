<script lang="ts">
interface Action {
  label: string;
  href?: string;
  onActivate?: () => void;
  variant?: 'primary' | 'secondary';
}

interface Props {
  title: string;
  text: string;
  mode?: 'dashboard' | 'compact';
  headingLevel?: 2 | 4;
  action?: Action;
}

let {title, text, mode = 'dashboard', headingLevel = 2, action}: Props =
  $props();
</script>

<section
  class="mndw-empty-state"
  class:mndw-empty-state--compact={mode === 'compact'}
>
  <svelte:element
    this={`h${headingLevel}`}
    class="mndw-empty-state__title"
  >
    {title}
  </svelte:element>
  <p class="mndw-empty-state__text">{text}</p>
  {#if action?.href !== undefined}
    <a
      class="mndw-link"
      href={action.href}
    >{action.label}</a>
  {:else if action?.onActivate !== undefined}
    <mndw-button
      variant={action.variant ?? 'primary'}
      onclick={action.onActivate}
    >
      {action.label}
    </mndw-button>
  {/if}
</section>
