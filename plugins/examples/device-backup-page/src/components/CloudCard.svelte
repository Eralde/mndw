<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwCheckbox, MndwInput, MndwRadioGroup, MndwSwitch} from '@mndw/ui';
import type {ApiFailure, CloudInput, CloudKind, CloudSaved, CloudSettings, Reply} from '../model/api';
import {CLOUD_KEEP_MAX, CLOUD_KEEP_MIN, secretIsKept} from '../model/cloud-form';
import {CLOUD_CODES, describeCloudFailure} from '../model/cloud-text';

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
  onSave: (input: CloudInput) => Promise<Reply<CloudSaved>>;
  /** Asks first, then erases: the defaults when it did, null when the user declined, `failed` when it did not work. */
  onForget: () => Promise<CloudSettings | 'failed' | null>;
  /** Whether the form holds something that is not saved; the page asks before it takes the card away. */
  dirty?: boolean;
}

let {settings, i18n, onSave, onForget, dirty = $bindable(false)}: Props = $props();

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
// What runs now: a save that is checked first, a save as it is, or an erase.
let working = $state<'check' | 'save' | 'forget' | null>(null);
const busy = $derived(working !== null);
let problems = $state<Partial<Record<Field, string>>>({});
// A check that failed with the server's answer; the form can still be saved with it.
let failure = $state<ApiFailure | null>(null);
let outcome = $state<{warning: string | null} | null>(null);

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
  // A saved secret never stays in the page. After a failed check it does, because "Save anyway" sends it.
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
const kept = $derived(secretIsKept(saved, {kind, url, endpoint, bucket}));
const showSecretSet = $derived(kept && !replacing);
const failed = $derived.by(() => failure === null ? null : describeCloudFailure(failure, noDelete, i18n));

function touched(field?: Field): void {
  failure = null;
  outcome = null;

  if (field !== undefined && problems[field] !== undefined) {
    problems = {...problems, [field]: undefined};
  }
}

function problemText(code: string, field: string | null = null): string {
  // The S3 address is refused for more than the scheme: a path after the host.
  const key = code === 'bad-cloud-url' && field === 'endpoint' ? 'bad-cloud-url-s3' : code;

  return i18n.t(CLOUD_CODES.includes(code) ? `cloud.code.${key}` : 'cloud.error.unknown');
}

function inputOf(force: boolean): CloudInput {
  const common = {
    enabled,
    kind,
    folder: folder.trim(),
    // With "Do not delete" on the field is hidden, so a text that is not a number falls back to the stored count.
    keepCloud: keepValue ?? saved.keepCloud,
    noDelete,
    // Turning the cloud off needs no check, so a switched-off form is saved as is.
    force: force || !enabled,
  };

  return kind === 'webdav'
    ? {...common, webdav: {url: url.trim(), user: user.trim(), password: showSecretSet ? '' : password}}
    : {...common,
      s3: {endpoint: endpoint.trim(), region: region.trim(), bucket: bucket.trim(), accessKey: accessKey.trim(),
        secretKey: showSecretSet ? '' : secretKey.trim()}};
}

async function save(force: boolean): Promise<void> {
  if (busy) {
    return;
  }

  if (!noDelete && keepValue === null) {
    problems = {keepCloud: problemText('bad-keep-cloud')};

    return;
  }

  // Turning the cloud off needs no check, so only an enabled form that is not forced is checked.
  working = force || !enabled ? 'save' : 'check';
  problems = {};
  failure = null;
  outcome = null;

  try {
    const reply = await onSave(inputOf(force));

    if (reply.ok) {
      adopt(reply.value.settings);
      outcome = {warning: reply.value.warning};
    } else if (reply.failure.status === 422) {
      failure = reply.failure;
    } else {
      const field = reply.failure.field;

      problems = {
        [FIELDS.find((name) => name === field) ?? 'form']: problemText(reply.failure.code, field),
      };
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
  outcome = null;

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
  class="mndw-card cloud"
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
  <p class="hint">{i18n.t('cloud.kind-hint')}</p>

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
    }, i18n.t('cloud.s3.access-key-hint'))}
    {@render secret('cloud-secret-key', i18n.t('cloud.s3.secret-key'), secretKey, 'secretKey', (value) => {
      secretKey = value;
    }, i18n.t('cloud.s3.secret-key-hint'))}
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
    <li>{i18n.t('cloud.note.app-password')}</li>
    <li>{i18n.t('cloud.note.https')}</li>
    <li>{i18n.t('cloud.note.folders')}</li>
    {#if kind === 'webdav' && noDelete}
      <li data-testid="cloud-note-webdav">{i18n.t('cloud.note.webdav-rename')}</li>
    {:else if kind === 's3'}
      <li data-testid="cloud-note-b2">{i18n.t('cloud.note.b2-versions')}</li>
    {/if}
  </ul>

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
      <mndw-button
        slot="actions"
        size="sm"
        data-testid="cloud-save-anyway"
        disabled={busy}
        onclick={() => void save(true)}
      >{i18n.t('cloud.save-anyway')}</mndw-button>
    </mndw-status-notice>
  {/if}

  <div class="actions">
    <mndw-button
      variant="primary"
      data-testid="cloud-save"
      disabled={busy}
      onclick={() => void save(false)}
    >{i18n.t(enabled ? 'cloud.check-save' : 'cloud.save')}</mndw-button>
    {#if stored}
      <mndw-button
        variant="secondary"
        data-testid="cloud-forget"
        disabled={busy}
        onclick={() => void forget()}
      >{i18n.t('cloud.forget')}</mndw-button>
    {/if}
    {#if working === 'check' || working === 'save'}
      <span
        class="hint"
        data-testid="cloud-working"
      >{i18n.t(working === 'check' ? 'cloud.checking' : 'cloud.saving')}</span>
    {:else if outcome !== null}
      <span
        class="hint"
        role="status"
        data-testid="cloud-saved"
      >{i18n.t('cloud.saved')}</span>
    {/if}
    {#if problems.form !== undefined}
      <span
        class="problem"
        role="alert"
        data-testid="cloud-form-problem"
      >{problems.form}</span>
    {/if}
  </div>

  {#if outcome !== null && outcome.warning !== null}
    <mndw-status-notice
      tone="warning"
      data-testid="cloud-saved-warning"
    >{problemText(outcome.warning)}</mndw-status-notice>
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
)}
  {#if showSecretSet}
    <div
      class="secret"
      data-testid={`${testId}-set`}
    >
      <span class="label">{label}</span>
      <span class="mndw-badge mndw-badge--success">{i18n.t('cloud.secret-set')}</span>
      <mndw-button
        size="sm"
        variant="secondary"
        data-testid={`${testId}-replace`}
        onclick={() => (replacing = true)}
      >{i18n.t('cloud.secret-replace')}</mndw-button>
    </div>
  {:else}
    <mndw-field
      class="field"
      {label}
      {hint}
      error={problems[field] ?? ''}
    >
      <mndw-input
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
  {/if}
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

.label {
  font-weight: var(--mndw-weight-semibold);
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
