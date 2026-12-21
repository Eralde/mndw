<script lang="ts">
import type {PaletteTokenMap} from '@mndw/sdk';
import type {MndwDropzone} from '@mndw/ui';
import {type PaletteContrastWarning, validateImportedPalette} from '@mndw/sdk-internal/palette';
import {hostT} from '../../../services/host-i18n.svelte.js';

interface Props {
  disabled: boolean;
  onImportStart: () => void;
  onPreview: (
    palette: PaletteTokenMap,
    warnings: PaletteContrastWarning[],
  ) => void;
  onErrors: (errors: string[]) => void;
}

let {disabled, onImportStart, onPreview, onErrors}: Props = $props();

async function read(file: File): Promise<void> {
  let text: string;

  try {
    text = await file.text();
  } catch (error) {
    console.error('[mndw] Could not read palette file:', error);
    onErrors([hostT('settings.palette.read-failed')]);

    return;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    console.error('[mndw] Could not parse palette JSON:', error);
    onErrors([hostT('settings.palette.invalid-json')]);

    return;
  }

  const validation = validateImportedPalette(parsed);

  if (validation.palette === null) {
    // Structural errors carry arbitrary SDK wording; keep details in the
    // console and show a localized generic message.
    console.error('[mndw] Imported palette is invalid:', validation.structuralErrors);
    onErrors([hostT('settings.palette.invalid-structure')]);

    return;
  }

  if (validation.warnings.length > 0) {
    console.warn('[mndw] Ignored derived palette tokens from imported file.', validation.warnings);
  }

  onPreview(validation.palette, validation.contrastWarnings);
}

function begin(file: File): void {
  if (disabled) {
    return;
  }

  onImportStart();
  void read(file);
}

function onFiles(event: Event): void {
  const file = (event.currentTarget as MndwDropzone).files[0];

  if (file) {
    begin(file);
  }
}
</script>

<mndw-dropzone
  accept=".json,application/json"
  heading={hostT('settings.palette.drop-title')}
  hint={hostT('settings.palette.drop-hint')}
  browse={hostT('settings.palette.drop-browse')}
  {disabled}
  onchange={onFiles}
></mndw-dropzone>
