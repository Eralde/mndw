<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwInput, MndwSelect} from '@mndw/ui';
import type {DiskInfo} from '../model/api';
import {diskName, formatSize} from '../model/format';

interface Props {
  disks: DiskInfo[] | null;
  /** The disk chosen in the form: a UUID, or an empty text. */
  disk: string;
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
// A saved disk the router no longer lists stays in the picker, so the form does not forget it.
const missing = $derived(disk !== '' && disks !== null && chosen === null);
const noDisks = $derived(disks !== null && disks.length === 0 && disk === '' && disksError === null);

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
  <div class="heading">
    <h2
      id="destination-title"
      class="mndw-type-heading-3"
    >
      {i18n.t('destination.title')}
    </h2>
    <mndw-button
      variant="secondary"
      size="sm"
      data-testid="refresh-disks"
      onclick={onRefresh}
    >{i18n.t('destination.refresh')}</mndw-button>
  </div>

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
  {:else if disks !== null}
    <mndw-field
      class="field"
      label={i18n.t('destination.disk')}
      error={diskProblem ?? ''}
    >
      <mndw-select
        data-testid="disk-select"
        value={disk}
        placeholder={i18n.t('destination.choose')}
        onchange={(event: Event) => onDisk((event.currentTarget as MndwSelect).value)}
      >
        {#each disks as candidate (candidate.uuid)}
          <mndw-option
            value={candidate.uuid}
            disabled={!candidate.usable}
          >{optionText(candidate)}</mndw-option>
        {/each}
        {#if missing}
          <mndw-option value={disk}>{i18n.t('destination.away', {uuid: disk})}</mndw-option>
        {/if}
      </mndw-select>
    </mndw-field>

    {#if chosen?.entware === true}
      <p
        class="hint"
        data-testid="entware-line"
      >
        {i18n.t('destination.entware')}
      </p>
    {/if}

    <mndw-field
      class="field"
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
  {/if}

  <mndw-field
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

<style>
.destination {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
}

.heading {
  display: flex;
  gap: var(--mndw-space-2);
  justify-content: space-between;
  align-items: center;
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

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}
</style>
