<script lang="ts">
import type {PaletteTokenMap} from '@mndw/sdk';
import {PALETTE_CSS_VARIABLES, type PaletteContrastWarning} from '@mndw/sdk-internal/palette';
import {hostT} from '../../../services/host-i18n.svelte.js';

interface Props {
  palette: PaletteTokenMap;
  warnings: PaletteContrastWarning[];
  busy: boolean;
  error: string;
  onConfirm: () => void;
  onDiscard: () => void;
}

let {palette, warnings, busy, error, onConfirm, onDiscard}: Props = $props();

const themes = ['dark', 'light'] as const;
let byTheme = $derived.by(() => {
  return themes.map((theme) => ({
    theme,
    entries: warnings.filter((warning) => warning.theme === theme),
  }));
});

function themeLabel(theme: (typeof themes)[number]): string {
  return theme === 'dark'
    ? hostT('settings.palette.theme-dark')
    : hostT('settings.palette.theme-light');
}
</script>

<div class="mndw-palette-preview">
  <p>{hostT('settings.palette.preview-note')}</p>

  {#each themes as theme (theme)}
    <div>
      <h3>{themeLabel(theme)}</h3>
      <ul class="mndw-palette-preview__swatches">
        {#each PALETTE_CSS_VARIABLES as variable (variable.token)}
          <li>
            <span
              class="mndw-palette-preview__chip"
              style="background: {palette[theme][variable.token]}"
            ></span>
            {variable.token}
          </li>
        {/each}
      </ul>
    </div>
  {/each}

  {#each byTheme as group (group.theme)}
    {#if group.entries.length > 0}
      <div class="mndw-palette-preview__warnings">
        <h3>
          {
            hostT(
              'settings.palette.contrast-warnings',
              {
                theme: themeLabel(group.theme),
              },
            )
          }
        </h3>
        <ul>
          {#each group.entries as warning (warning.pair)}
            <li>
              {
                hostT(
                  'settings.palette.warning-item',
                  {pair: warning.pair, ratio: warning.ratio, min: warning.min},
                )
              }
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/each}

  {#if error}
    <div
      class="mndw-alert mndw-alert--danger"
      role="alert"
    >
      {error}
    </div>
  {/if}

  <div class="mndw-palette-preview__actions">
    <mndw-button
      variant="primary"
      disabled={busy}
      onclick={onConfirm}
    >
      {hostT('settings.palette.confirm')}
    </mndw-button>
    <mndw-button
      variant="ghost"
      disabled={busy}
      onclick={onDiscard}
    >
      {hostT('settings.palette.discard')}
    </mndw-button>
  </div>
</div>

<style>
.mndw-palette-preview {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
}

.mndw-palette-preview__swatches {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
  font: var(--mndw-type-caption);
}

.mndw-palette-preview__swatches li {
  display: flex;
  gap: var(--mndw-space-1);
  align-items: center;
}

.mndw-palette-preview__chip {
  display: inline-block;
  width: 1rem;
  height: 1rem;
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
}

.mndw-palette-preview__warnings {
  color: var(--mndw-warning, var(--mndw-text));
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

/* Error text can carry a token name or path, which has no break opportunity. */
.mndw-palette-preview > .mndw-alert {
  overflow-wrap: anywhere;
}

.mndw-palette-preview__actions {
  display: flex;
  gap: var(--mndw-space-2);
}
</style>
