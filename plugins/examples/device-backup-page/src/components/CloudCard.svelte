<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwCheckbox, MndwInput, MndwRadioGroup, MndwSwitch} from '@mndw/ui';
import type {ApiFailure, CloudChecked, CloudInput, CloudKind, CloudSettings, Reply} from '../model/api';
import {CLOUD_KEEP_MAX, CLOUD_KEEP_MIN, secretIsKept} from '../model/cloud-form';
import {CLOUD_CODES, describeCloudFailure} from '../model/cloud-text';
import HelpTip from './HelpTip.svelte';

// The fields a refusal can name; anything else is shown for the form as a whole.
const FIELDS = [
  'url',
  'user',
  'password',
  'endpoint',
  'region',
  'bucket',
  'accessKey',
  'secretKey',
  'folder',
  'keepCloud',
] as const;

type Field = (typeof FIELDS)[number] | 'form';

interface Props {
  /** What is stored now; the form starts from it and follows the answers of its own saves. */
  settings: CloudSettings;
  i18n: Translator;
  /** Saves the form as it is, with no check. */
  onSave: (input: CloudInput) => Promise<Reply<CloudSettings>>;
  /** Tests the values on screen against the cloud service and saves nothing. */
  onCheck: (input: CloudInput) => Promise<Reply<CloudChecked>>;
  /** Asks first, then erases: the defaults when it did, null when the user declined, `failed` when it did not work. */
  onForget: () => Promise<CloudSettings | 'failed' | null>;
  /** Whether the schedule is on in the form: with it off, a copy goes to the cloud only after "Back up now". */
  scheduleOn: boolean;
  /** No disk is chosen, so nothing is sent; the card keeps its values and is shown dimmed. */
  inactive: boolean;
  /** The page is saving the tab: the fields and buttons stay off until it is done. */
  locked: boolean;
  /** Whether the form holds something that is not saved; the page asks before it takes the card away. */
  dirty?: boolean;
  /** Whether the card is checking, saving or erasing; the page keeps its Save and Cancel off meanwhile. */
  occupied?: boolean;
}

let {
  settings,
  i18n,
  onSave,
  onCheck,
  onForget,
  scheduleOn,
  inactive,
  locked,
  dirty = $bindable(false),
  occupied = $bindable(false),
}: Props = $props();

// svelte-ignore state_referenced_locally
let saved = $state<CloudSettings>({...settings});
let enabled = $state(false);
let kind = $state<CloudKind>('webdav');
let url = $state('');
let user = $state('');
let password = $state('');
let endpoint = $state('');
let region = $state('');
let bucket = $state('');
let accessKey = $state('');
let secretKey = $state('');
let folder = $state('');
let keepText = $state('');
let noDelete = $state(false);
// The user asked to type a new secret although the stored one would still be kept.
let replacing = $state(false);
// What runs now: a check of the values, a save as they are, or an erase.
let working = $state<'check' | 'save' | 'forget' | null>(null);
const busy = $derived(working !== null || locked);
let problems = $state<Partial<Record<Field, string>>>({});
// A check that failed with the server's answer; the form can still be saved with it.
let failure = $state<ApiFailure | null>(null);
// A check that passed, with the warning it left.
let checked = $state<CloudChecked | null>(null);

function adopt(next: CloudSettings): void {
  saved = {...next};
  enabled = next.enabled;
  kind = next.kind;
  url = next.webdav?.url ?? '';
  user = next.webdav?.user ?? '';
  endpoint = next.s3?.endpoint ?? '';
  region = next.s3?.region ?? '';
  bucket = next.s3?.bucket ?? '';
  accessKey = next.s3?.accessKey ?? '';
  folder = next.folder;
  keepText = String(next.keepCloud);
  noDelete = next.noDelete;
  // A saved secret never stays in the page.
  password = '';
  secretKey = '';
  replacing = false;
}

// svelte-ignore state_referenced_locally
adopt(settings);

const keepValue = $derived.by((): number | null => {
  const value = Number(keepText.trim());

  return keepText.trim() !== '' && Number.isInteger(value) && value >= CLOUD_KEEP_MIN && value <= CLOUD_KEEP_MAX
    ? value
    : null;
});
$effect(() => {
  const w = saved.webdav;
  const s = saved.s3;

  dirty = enabled !== saved.enabled || kind !== saved.kind || folder !== saved.folder
    || keepText !== String(saved.keepCloud) || noDelete !== saved.noDelete || url !== (w?.url ?? '')
    || user !== (w?.user ?? '') || endpoint !== (s?.endpoint ?? '') || region !== (s?.region ?? '')
    || bucket !== (s?.bucket ?? '') || accessKey !== (s?.accessKey ?? '') || password !== '' || secretKey !== '';
});
$effect(() => {
  occupied = working !== null;
});
const kept = $derived(secretIsKept(saved, {kind, url, endpoint, bucket}));
const showSecretSet = $derived(kept && !replacing);
const failed = $derived.by(() => failure === null ? null : describeCloudFailure(failure, noDelete, i18n));

function touched(field?: Field): void {
  failure = null;
  checked = null;

  if (field !== undefined && problems[field] !== undefined) {
    problems = {...problems, [field]: undefined};
  }
}

function problemText(code: string, field: string | null = null): string {
  // The S3 address is refused for more than the scheme: a path after the host.
  const key = code === 'bad-cloud-url' && field === 'endpoint' ? 'bad-cloud-url-s3' : code;

  return i18n.t(CLOUD_CODES.includes(code) ? `cloud.code.${key}` : 'cloud.error.unknown');
}

// A check asks for the form as if it were on, so a missing password or key is named; a save sends it as it is and
// never tests it.
function inputOf(check: boolean): CloudInput {
  const common = {
    enabled: check || enabled,
    kind,
    folder: folder.trim(),
    // With "Do not delete" on the field is hidden, so a text that is not a number falls back to the stored count.
    keepCloud: keepValue ?? saved.keepCloud,
    noDelete,
  };

  return kind === 'webdav'
    ? {...common, webdav: {url: url.trim(), user: user.trim(), password: showSecretSet ? '' : password}}
    : {...common,
      s3: {endpoint: endpoint.trim(), region: region.trim(), bucket: bucket.trim(), accessKey: accessKey.trim(),
        secretKey: showSecretSet ? '' : secretKey.trim()}};
}

function refuse(failed: ApiFailure): void {
  const field = failed.field;

  problems = {
    [FIELDS.find((name) => name === field) ?? 'form']: problemText(failed.code, field),
  };
}

/** Whether the form can be sent at all: the number of copies is the only thing the page itself judges. */
function localProblem(): boolean {
  if (!noDelete && keepValue === null) {
    problems = {keepCloud: problemText('bad-keep-cloud')};

    return true;
  }

  return false;
}

/** Saves the form as it is. The page's Save calls it; a refusal is shown at its field, and the answer says so. */
export async function save(): Promise<'saved' | 'refused'> {
  // The page locks the card for the whole Save, so only the card's own work can be in the way here.
  if (working !== null || localProblem()) {
    return 'refused';
  }

  working = 'save';
  problems = {};
  failure = null;
  checked = null;

  try {
    const reply = await onSave(inputOf(false));

    if (reply.ok) {
      adopt(reply.value);

      return 'saved';
    }

    refuse(reply.failure);
  } catch {
    problems = {form: i18n.t('cloud.error.unreachable')};
  } finally {
    working = null;
  }

  return 'refused';
}

/** Puts every field back to the saved values and drops what was typed for a secret. */
export function cancel(): void {
  adopt(saved);
  problems = {};
  failure = null;
  checked = null;
}

async function check(): Promise<void> {
  if (busy || localProblem()) {
    return;
  }

  working = 'check';
  problems = {};
  failure = null;
  checked = null;

  try {
    const reply = await onCheck(inputOf(true));

    if (reply.ok) {
      checked = reply.value;
    } else if (reply.failure.status === 422) {
      failure = reply.failure;
    } else {
      refuse(reply.failure);
    }
  } catch {
    problems = {form: i18n.t('cloud.error.unreachable')};
  } finally {
    working = null;
  }
}

async function forget(): Promise<void> {
  if (busy) {
    return;
  }

  working = 'forget';
  problems = {};
  failure = null;
  checked = null;

  try {
    const defaults = await onForget();

    if (defaults === 'failed') {
      problems = {form: i18n.t('cloud.error.forget')};
    } else if (defaults !== null) {
      adopt(defaults);
    }
  } finally {
    working = null;
  }
}

const stored = $derived(saved.webdav !== null || saved.s3 !== null);
const valueOf = (event: Event): string => (event.currentTarget as MndwInput).value;
</script>

<section
  class={['mndw-card', 'cloud', inactive && 'inactive']}
  aria-labelledby="cloud-title"
  data-testid="cloud-card"
>
  <h2
    id="cloud-title"
    class="mndw-type-heading-3"
  >
    {i18n.t('cloud.title')}
  </h2>

  <mndw-switch
    data-testid="cloud-switch"
    checked={enabled}
    disabled={busy}
    onchange={(event: Event) => {
      enabled = (event.currentTarget as MndwSwitch).checked;
      touched();
    }}
  >{i18n.t('cloud.switch')}</mndw-switch>

  <div class="kind">
    <mndw-radio-group
      data-testid="cloud-kind"
      label={i18n.t('cloud.kind')}
      orientation="horizontal"
      value={kind}
      disabled={busy}
      onchange={(event: Event) => {
        kind = (event.currentTarget as MndwRadioGroup).value === 's3' ? 's3' : 'webdav';
        // What was typed for the other kind must not come back under a "Set" badge.
        password = '';
        secretKey = '';
        replacing = false;
        touched();
      }}
    >
      <mndw-radio value="webdav">{i18n.t('cloud.kind.webdav')}</mndw-radio>
      <mndw-radio value="s3">{i18n.t('cloud.kind.s3')}</mndw-radio>
    </mndw-radio-group>
    <HelpTip
      testId="cloud-kind-help"
      label={i18n.t('cloud.help.kind-label')}
      text={i18n.t('cloud.help.kind')}
    />
  </div>

  {#if kind === 'webdav'}
    {@render text(
      'cloud-url',
      i18n.t('cloud.webdav.url'),
      url,
      'url',
      (value) => {
        url = value;
      },
      i18n.t('cloud.webdav.url-hint'),
      'https://',
    )}
    {@render text('cloud-user', i18n.t('cloud.webdav.user'), user, 'user', (value) => {
      user = value;
    })}
    {@render secret('cloud-password', i18n.t('cloud.webdav.password'), password, 'password', (value) => {
      password = value;
    })}
  {:else}
    {@render text(
      'cloud-endpoint',
      i18n.t('cloud.s3.endpoint'),
      endpoint,
      'endpoint',
      (value) => {
        endpoint = value;
      },
      i18n.t('cloud.s3.endpoint-hint'),
      'https://',
    )}
    {@render text('cloud-region', i18n.t('cloud.s3.region'), region, 'region', (value) => {
      region = value;
    }, i18n.t('cloud.s3.region-hint'))}
    {@render text('cloud-bucket', i18n.t('cloud.s3.bucket'), bucket, 'bucket', (value) => {
      bucket = value;
    })}
    {@render text('cloud-access-key', i18n.t('cloud.s3.access-key'), accessKey, 'accessKey', (value) => {
      accessKey = value;
    })}
    {@render secret(
      'cloud-secret-key',
      i18n.t('cloud.s3.secret-key'),
      secretKey,
      'secretKey',
      (value) => {
        secretKey = value;
      },
      '',
      true,
    )}
  {/if}

  {@render text('cloud-folder', i18n.t('cloud.folder'), folder, 'folder', (value) => {
      folder = value;
    }, i18n.t(kind === 's3' ? 'cloud.folder-hint-s3' : 'cloud.folder-hint'))}

  <mndw-checkbox
    data-testid="cloud-no-delete"
    checked={noDelete}
    disabled={busy}
    onchange={(event: Event) => {
      noDelete = (event.currentTarget as MndwCheckbox).checked;
      touched();
    }}
  >{i18n.t('cloud.no-delete')}</mndw-checkbox>
  {#if noDelete}
    <p class="hint">{i18n.t('cloud.no-delete-hint')}</p>
  {:else}
    <mndw-field
      label={i18n.t('cloud.keep')}
      hint={i18n.t('cloud.keep-hint')}
      error={problems.keepCloud ?? ''}
    >
      <mndw-input
        class="keep"
        data-testid="cloud-keep"
        type="number"
        min="1"
        max="30"
        value={keepText}
        disabled={busy}
        oninput={(event: Event) => {
          keepText = valueOf(event);
          touched('keepCloud');
        }}
      ></mndw-input>
    </mndw-field>
  {/if}

  <ul class="notes">
    <li>{i18n.t('cloud.note.https')}</li>
    <li>{i18n.t('cloud.note.folders')}</li>
    {#if kind === 'webdav' && noDelete}
      <li data-testid="cloud-note-webdav">{i18n.t('cloud.note.webdav-rename')}</li>
    {/if}
  </ul>

  {#if enabled && !scheduleOn && !inactive}
    <p
      class="hint"
      data-testid="cloud-schedule-off"
    >
      {i18n.t('cloud.note.schedule-off')}
    </p>
  {/if}

  {#if failed !== null}
    <mndw-status-notice
      tone="warning"
      data-testid="cloud-check-failed"
      data-code={failure?.code ?? ''}
    >
      <span data-testid="cloud-check-text">{failed.text}</span>
      <div slot="details">
        {#if failed.detail !== ''}
          <span class="detail">{failed.detail}</span>
        {/if}
        <span class="detail">{i18n.t('cloud.check-failed-hint')}</span>
      </div>
    </mndw-status-notice>
  {/if}

  <div class="actions">
    <mndw-button
      variant="secondary"
      data-testid="cloud-check"
      disabled={busy}
      onclick={() => void check()}
    >{i18n.t('cloud.check')}</mndw-button>
    {#if stored}
      <mndw-button
        variant="secondary"
        data-testid="cloud-forget"
        disabled={busy}
        onclick={() => void forget()}
      >{i18n.t('cloud.forget')}</mndw-button>
    {/if}
    {#if working === 'check'}
      <span
        class="hint"
        data-testid="cloud-working"
      >{i18n.t('cloud.checking')}</span>
    {:else if checked !== null}
      <span
        class="hint"
        role="status"
        data-testid="cloud-check-ok"
      >{i18n.t('cloud.check-ok')}</span>
    {/if}
    {#if problems.form !== undefined}
      <span
        class="problem"
        role="alert"
        data-testid="cloud-form-problem"
      >{problems.form}</span>
    {/if}
  </div>

  {#if checked !== null && checked.warning !== null}
    <mndw-status-notice
      tone="warning"
      data-testid="cloud-check-warning"
    >{problemText(checked.warning)}</mndw-status-notice>
  {/if}
</section>

{#snippet text(
  testId: string,
  label: string,
  value: string,
  field: Field,
  set: (value: string) => void,
  hint = '',
  placeholder = '',
)}
  <mndw-field
    class="field"
    {label}
    {hint}
    error={problems[field] ?? ''}
  >
    <mndw-input
      data-testid={testId}
      autocomplete="off"
      {placeholder}
      {value}
      disabled={busy}
      oninput={(event: Event) => {
        set(valueOf(event));
        touched(field);
      }}
    ></mndw-input>
  </mndw-field>
{/snippet}

{#snippet secret(
  testId: string,
  label: string,
  value: string,
  field: Field,
  set: (value: string) => void,
  hint = '',
  b2Help = false,
)}
  {#if showSecretSet}
    <div
      class="secret"
      data-testid={`${testId}-set`}
    >
      <span class="label-row">
        <span class="label">{label}</span>
        {#if b2Help}
          {@render b2Tip()}
        {/if}
      </span>
      <span class="mndw-badge mndw-badge--success">{i18n.t('cloud.secret-set')}</span>
      <mndw-button
        size="sm"
        variant="secondary"
        data-testid={`${testId}-replace`}
        onclick={() => {
          replacing = true;
          touched();
        }}
      >{i18n.t('cloud.secret-replace')}</mndw-button>
    </div>
  {:else}
    <div class="field secret-field">
      <!-- The field draws no room beside its label for a control, so with the (?) the label is ours: a real label
           for the input, with the (?) next to it and not inside it, so the input is named by the label text alone. -->
      {#if b2Help}
        <div class="label-row">
          <label
            class="label"
            for={`${testId}-input`}
          >{label}</label>
          {@render b2Tip()}
        </div>
      {/if}
      <mndw-field
        label={b2Help ? '' : label}
        {hint}
        error={problems[field] ?? ''}
      >
        <mndw-input
          id={`${testId}-input`}
          data-testid={testId}
          type="password"
          autocomplete="new-password"
          {value}
          disabled={busy}
          oninput={(event: Event) => {
            set(valueOf(event));
            touched(field);
          }}
        ></mndw-input>
      </mndw-field>
    </div>
  {/if}
{/snippet}

<!-- Backblaze B2 names its keys differently; the note sits with the field that is asked for the odd name. -->
{#snippet b2Tip()}
  <HelpTip
    testId="cloud-b2-help"
    label={i18n.t('cloud.help.b2-label')}
    text={i18n.t('cloud.help.b2-text')}
  />
{/snippet}

<style>
.cloud {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
}

h2,
p {
  margin: 0;
}

.field {
  max-width: 40rem;
}

.keep {
  max-width: 8rem;
}

.secret {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
}

.secret-field {
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-1);
}

/* The label and its (?) stay together when the row wraps. */
.label-row {
  display: inline-flex;
  gap: var(--mndw-space-1);
  align-items: center;
}

.label {
  color: var(--mndw-text);
  font-weight: var(--mndw-weight-semibold);
}

.kind {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
}

/* With no disk nothing is sent; the values stay editable and are shown dimmed. */
.inactive {
  opacity: 0.55;
}

.notes {
  display: grid;
  gap: var(--mndw-space-1);
  margin: 0;
  padding-left: var(--mndw-space-4);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.detail {
  display: block;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-3);
  align-items: center;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
