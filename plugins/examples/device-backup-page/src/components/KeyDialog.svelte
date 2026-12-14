<script lang="ts">
import {onDestroy} from 'svelte';
import type {Readable} from 'svelte/store';
import type {PluginRciManager, Translator} from '@mndw/sdk';
import type {MndwInput} from '@mndw/ui';
import {DEFAULT_LIMITS, type KeyStrength} from '../model/key-strength';
import {setBackupPassword, validateBackupPassword} from '../services/backup-password';

interface Props {
  translator: Readable<Translator>;
  rci: PluginRciManager;
  /** A key is set already: the dialog then warns about the copies on the disk. */
  hasKey: boolean;
  /** Called once with whether the router took the key; the host closes the dialog from there. */
  onDone: (ok: boolean) => void;
  /**
   * Called when the request to the router ends, whatever it said, and also when the dialog was closed meanwhile: the
   * router may have taken the key after the user gave up waiting, and the page has to read the state again.
   */
  onSettled: () => void;
}

let {translator, rci, hasKey, onDone, onSettled}: Props = $props();

/** The router's low / fair / good as the indicator's weak / average / strong; none before a verdict. */
type Level = 'weak' | 'average' | 'strong';

const LEVELS: Record<KeyStrength['strength'], Level> = {low: 'weak', fair: 'average', good: 'strong'};

/** How long the typing pauses before the router is asked how strong the key is. */
const CHECK_DELAY_MS = 300;
/** A check that has not answered this long after the last keystroke no longer holds Set back. */
const GIVE_UP_MS = 3000;

// The key lives only in these two fields and in the request. It is gone from them as soon as the request ends.
let key = $state('');
let repeat = $state('');
let busy = $state(false);
let failed = $state(false);
// The verdict belongs to the text it was asked for; once the text changes it is stale and does not block.
let verdict = $state<{for: string; value: KeyStrength | null} | null>(null);
// A check for the text in the field is waiting or on its way. Set stays off until it answers, so a key the router would
// call low is not sent before its verdict; a check that hangs is dropped from the wait after GIVE_UP_MS.
let checking = $state(false);

let timer: ReturnType<typeof setTimeout> | null = null;
let giveUp: ReturnType<typeof setTimeout> | null = null;
let abort: AbortController | null = null;

const mismatch = $derived(repeat !== '' && repeat !== key);
const answered = $derived(verdict !== null && verdict.for === key);
const current = $derived(verdict !== null && verdict.for === key ? verdict.value : null);
const level = $derived<Level | null>(current === null ? null : LEVELS[current.strength]);
const weak = $derived(level === 'weak');
const canSet = $derived(!busy && key !== '' && key === repeat && !weak && !checking);

function stopChecking(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }

  if (giveUp !== null) {
    clearTimeout(giveUp);
    giveUp = null;
  }

  abort?.abort();
  abort = null;
}

function onKey(text: string): void {
  key = text;
  failed = false;
  stopChecking();

  if (text === '') {
    verdict = null;
    checking = false;

    return;
  }

  checking = true;
  giveUp = setTimeout(() => {
    giveUp = null;
    checking = false;
  }, GIVE_UP_MS);
  timer = setTimeout(() => {
    timer = null;

    const own = new AbortController();

    abort = own;
    void validateBackupPassword(rci, text, own.signal).then((value) => {
      if (!own.signal.aborted) {
        verdict = {for: text, value};
        checking = false;
      }
    });
  }, CHECK_DELAY_MS);
}

async function submit(): Promise<void> {
  if (!canSet) {
    return;
  }

  const sent = key;

  stopChecking();
  checking = false;
  busy = true;
  failed = false;

  let ok = false;

  try {
    ok = await setBackupPassword(rci, sent);
  } finally {
    key = '';
    repeat = '';
    verdict = null;
    busy = false;
  }

  onSettled();

  if (ok) {
    onDone(true);
  } else {
    failed = true;
  }
}

onDestroy(stopChecking);

/** What a weak key is refused for, in plain words. */
function reasonOf(value: KeyStrength, t: Translator['t']): string {
  const known = ['too-short', 'blocklist', 'format', 'truncated'];
  const reason = value.reason !== null && known.includes(value.reason) ? value.reason : 'unknown';
  const sentence = t(`password.reason.${reason}`, {
    required: value.required ?? DEFAULT_LIMITS.required,
    maximum: value.maximum ?? DEFAULT_LIMITS.maximum,
  });

  return value.recommended === null || reason !== 'too-short'
    ? sentence
    : `${sentence} ${t('password.recommended', {recommended: value.recommended})}`;
}

/** The one line under the bar: the default hint before a verdict, then the text for the strength. */
function helperOf(value: KeyStrength | null, unknown: boolean, t: Translator['t']): string {
  if (value === null) {
    return t(unknown ? 'password.strength-unknown' : 'password.length-hint');
  }

  if (value.strength === 'low') {
    return reasonOf(value, t);
  }

  if (value.strength === 'good') {
    return t('password.strong');
  }

  const advice = value.recommended === null
    ? t('password.fair-hint')
    : t('password.recommended', {recommended: value.recommended});

  return `${t('password.average')} ${advice}`;
}
</script>

<form
  class="key-dialog"
  data-testid="key-dialog"
  onsubmit={(event: SubmitEvent) => {
    event.preventDefault();
    void submit();
  }}
>
  <p class="hint">{$translator.t('password.lost-warning')}</p>
  {#if hasKey}
    <p class="hint">{$translator.t('password.change-warning')}</p>
  {/if}

  <div class="key">
    <mndw-field label={$translator.t(hasKey ? 'password.new-key' : 'password.key')}>
      <!-- type="password" gives the field its show/hide eye. A weak key shows the error style. -->
      <mndw-input
        data-testid="key"
        type="password"
        autocomplete="new-password"
        aria-describedby="key-helper"
        value={key}
        invalid={weak}
        disabled={busy}
        oninput={(event: Event) => onKey((event.currentTarget as MndwInput).value)}
      ></mndw-input>
    </mndw-field>

    <!-- Three equal segments: weak one red, average two amber, strong all green, none grey. -->
    <div
      class="bar"
      aria-hidden="true"
      data-testid="key-bar"
      data-level={level ?? ''}
      data-checking={checking ? 'true' : 'false'}
    >
      <span class="segment"></span>
      <span class="segment"></span>
      <span class="segment"></span>
    </div>

    <!--
      While the router has not rated the text, this line replaces the helper visually. It is not a live region and is
      hidden from screen readers: a screen reader would otherwise say "Checking…" after every keystroke. The helper
      below keeps its text meanwhile, so the announced text changes only when the verdict arrives.
    -->
    {#if checking}
      <div
        class="helper"
        aria-hidden="true"
        data-testid="key-checking"
      >
        {$translator.t('password.checking')}
      </div>
    {/if}

    <div
      id="key-helper"
      class={['helper', weak && 'helper--error', checking && 'helper--quiet']}
      aria-live="polite"
      data-testid="key-strength"
      data-strength={level ?? ''}
      data-reason={current?.reason ?? ''}
    >
      {helperOf(current, answered, $translator.t)}
    </div>
  </div>

  <mndw-field
    label={$translator.t('password.repeat')}
    error={mismatch ? $translator.t('password.mismatch') : ''}
  >
    <mndw-input
      data-testid="key-repeat"
      type="password"
      autocomplete="new-password"
      value={repeat}
      disabled={busy}
      oninput={(event: Event) => (repeat = (event.currentTarget as MndwInput).value)}
    ></mndw-input>
  </mndw-field>

  {#if failed}
    <p
      class="failed"
      role="alert"
      data-testid="key-failed"
    >
      {$translator.t('password.failed')}
    </p>
  {/if}

  <div class="actions">
    <mndw-button
      variant="secondary"
      data-testid="key-cancel"
      disabled={busy}
      onclick={() => {
        if (!busy) {
          onDone(false);
        }
      }}
    >{$translator.t('action.cancel')}</mndw-button>
    <mndw-button
      variant="primary"
      data-testid="key-set"
      disabled={!canSet}
      onclick={() => void submit()}
    >{$translator.t(hasKey ? 'password.change' : 'password.save')}</mndw-button>
  </div>
</form>

<style>
.key-dialog {
  display: grid;
  gap: var(--mndw-space-3);
  min-width: min(420px, calc(100vw - 32px));
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

p {
  margin: 0;
}

.hint,
.helper {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.key {
  display: grid;
  gap: var(--mndw-space-2);
}

.bar {
  display: flex;
  gap: var(--mndw-space-1);
}

.segment {
  flex: 1;
  height: var(--mndw-space-1);
  border-radius: var(--mndw-space-1);
  background: var(--mndw-border);
  transition: background-color 0.2s ease;
}

.bar[data-level='weak'] .segment {
  background: var(--mndw-danger-bg);
}

.bar[data-level='weak'] .segment:first-child {
  background: var(--mndw-danger);
}

.bar[data-level='average'] .segment {
  background: var(--mndw-warning);
}

.bar[data-level='average'] .segment:last-child {
  background: var(--mndw-warning-bg);
}

.bar[data-level='strong'] .segment {
  background: var(--mndw-success);
}

/* Out of sight but still read: the visible line is "Checking…" until the verdict arrives. */
.helper--quiet {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.bar[data-checking='true'] .segment {
  animation: key-checking 1s ease-in-out infinite;
}

@keyframes key-checking {
  50% {
    opacity: 0.35;
  }
}

@media (prefers-reduced-motion: reduce) {
  .bar[data-checking='true'] .segment {
    animation: none;
  }
}

.helper--error {
  color: var(--mndw-danger);
}

.failed {
  color: var(--mndw-danger);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
