<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwInput, MndwSelect} from '@mndw/ui';
import type {DiskInfo} from '../model/api';
import {diskName, formatSize} from '../model/format';

interface Props {
  disks: DiskInfo[] | null;
  /** The disk chosen in the form: a UUID, or an empty text. */
  disk: string;
  /** The disk the settings hold now; it stays in the list while it is unplugged, so "Not selected" can be undone. */
  savedDisk: string;
  subfolder: string;
  /** Why the disk list could not be read: a code of the disks route, or null. */
  disksError: string | null;
  diskProblem: string | null;
  subfolderProblem: string | null;
  /** The copies to keep, as typed. */
  keepText: string;
  keepProblem: string | null;
  i18n: Translator;
  onDisk: (uuid: string) => void;
  onSubfolder: (value: string) => void;
  onKeep: (text: string) => void;
  onRefresh: () => void;
}

let {
  disks,
  disk,
  savedDisk,
  subfolder,
  disksError,
  diskProblem,
  subfolderProblem,
  keepText,
  keepProblem,
  i18n,
  onDisk,
  onSubfolder,
  onKeep,
  onRefresh,
}: Props = $props();

const chosen = $derived.by((): DiskInfo | null => disks?.find((candidate) => candidate.uuid === disk) ?? null);
// A disk the router no longer lists stays in the picker, so the form does not forget it, also after "Not selected".
const missing = $derived.by((): string[] => {
  const known = (uuid: string): boolean => disks?.some((candidate) => candidate.uuid === uuid) ?? true;

  return [...new Set([disk, savedDisk])].filter((uuid) => uuid !== '' && !known(uuid));
});
// With no disk the folder and the copies to keep still hold their values but do nothing; they are shown dimmed.
const inactive = $derived(disk === '');
const noDisks = $derived(
  disks !== null && disks.length === 0 && disk === '' && savedDisk === '' && disksError === null,
);

// The router names a disk's mount by its label, or by its UUID when it has none; this is how its own file views and the
// `copy` command write the place, so it is the path a user recognises.
const folderPath = $derived.by((): string => {
  const name = chosen !== null && chosen.label !== '' ? chosen.label : disk;

  return `${name}:/${subfolder}/`;
});

function optionText(candidate: DiskInfo): string {
  const parts = [
    diskName(candidate),
    i18n.t('destination.space', {
      free: formatSize(candidate.freeBytes, i18n),
      total: formatSize(candidate.totalBytes, i18n),
    }),
  ];

  if (candidate.fsType !== '') {
    parts.push(candidate.fsType);
  }

  if (!candidate.usable) {
    parts.push(i18n.t(`destination.problem.${candidate.problem ?? 'unknown'}`));
  }

  return parts.join(' · ');
}
</script>

<section
  class="mndw-card destination"
  aria-labelledby="destination-title"
  data-testid="destination-card"
>
  <h2
    id="destination-title"
    class="mndw-type-heading-3"
  >
    {i18n.t('destination.title')}
  </h2>

  {#if disksError !== null}
    <mndw-status-notice
      tone="warning"
      data-testid="disks-error"
    >{i18n.t(`destination.error.${disksError}`)}</mndw-status-notice>
  {/if}

  {#if noDisks}
    <div
      class="mndw-empty"
      role="status"
      data-testid="no-disk"
    >
      <strong>{i18n.t('destination.none.title')}</strong>
      <span>{i18n.t('destination.none.hint')}</span>
    </div>
    <div class="alone">{@render refresh()}</div>
  {:else if disks !== null}
    <!-- The button is the field's second child, so it sits on the select's row and the label stays above both. -->
    <mndw-field
      class="field pick"
      label={i18n.t('destination.disk')}
      error={diskProblem ?? ''}
    >
      <mndw-select
        data-testid="disk-select"
        value={disk}
        onchange={(event: Event) => onDisk((event.currentTarget as MndwSelect).value)}
      >
        <mndw-option value="">{i18n.t('destination.not-selected')}</mndw-option>
        {#each disks as candidate (candidate.uuid)}
          <mndw-option
            value={candidate.uuid}
            disabled={!candidate.usable}
          >{optionText(candidate)}</mndw-option>
        {/each}
        {#each missing as uuid (uuid)}
          <mndw-option value={uuid}>{i18n.t('destination.away', {uuid})}</mndw-option>
        {/each}
      </mndw-select>
      {@render refresh()}
    </mndw-field>

    {#if chosen?.entware === true}
      <p
        class="hint"
        data-testid="entware-line"
      >
        {i18n.t('destination.entware')}
      </p>
    {/if}

    <!-- The dimming is a class directive on the fields: a `class` attribute rebuilt on a change would drop the
         `mndw-field` class the kit adds, and the label and the input would fall onto one line. -->
    <mndw-field
      class="field"
      class:inactive
      label={i18n.t('destination.folder')}
      error={subfolderProblem ?? ''}
    >
      <mndw-input
        data-testid="subfolder"
        value={subfolder}
        oninput={(event: Event) => onSubfolder((event.currentTarget as MndwInput).value)}
      ></mndw-input>
    </mndw-field>

    {#if disk !== '' && subfolderProblem === null}
      <p
        class="path"
        data-testid="folder-path"
      >
        {i18n.t('destination.path')}
        <strong data-testid="folder-path-text">{folderPath}</strong>
      </p>
    {/if}
  {:else}
    <div class="alone">{@render refresh()}</div>
  {/if}

  <mndw-field
    class:inactive
    label={i18n.t('schedule.keep')}
    hint={i18n.t('schedule.keep-hint')}
    error={keepProblem ?? ''}
  >
    <mndw-input
      class="keep"
      data-testid="keep"
      type="number"
      min="1"
      max="30"
      value={keepText}
      oninput={(event: Event) => onKeep((event.currentTarget as MndwInput).value)}
    ></mndw-input>
  </mndw-field>
</section>

{#snippet refresh()}
  <mndw-button
    variant="secondary"
    size="sm"
    data-testid="refresh-disks"
    onclick={onRefresh}
  >{i18n.t('destination.refresh')}</mndw-button>
{/snippet}

<style>
.destination {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
}

/* The select and the button share a row, as the kit does for a switch; the label, the hint and the error take a row
   of their own. The select shrinks first and the button drops under it on a narrow card. */
.pick {
  flex-flow: row wrap;
  gap: var(--mndw-space-1) var(--mndw-space-2);
  align-items: center;
}

.pick > :global(.mndw-field__label),
.pick > :global(.mndw-field__hint),
.pick > :global(.mndw-field__error) {
  flex: 0 0 100%;
}

.pick > :global(mndw-select) {
  flex: 1 1 14rem;
  min-width: 0;
}

.alone {
  display: flex;
}

h2,
p {
  margin: 0;
}

.path {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

strong {
  color: var(--mndw-text);
  font-weight: var(--mndw-weight-semibold);
  overflow-wrap: anywhere;
}

/* The page is wide; a disk or a folder field stretched across all of it is hard to read. */
.field {
  max-width: 40rem;
}

.keep {
  max-width: 8rem;
}

.inactive {
  opacity: 0.55;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}
</style>
