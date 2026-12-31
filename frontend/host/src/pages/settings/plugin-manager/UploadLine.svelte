<script lang="ts">
import {composedContains, deepActiveElement} from '@mndw/ui';
import {tick} from 'svelte';
import type {Attachment} from 'svelte/attachments';

import {getHostServices} from '../../../host-services-context.js';
import type {UploadView} from './upload-view.svelte.js';

interface Props {
  view: UploadView;
  /** Which of the two places this copy stands in; the line shows in the one that matches `view.inDialog`. */
  place: 'page' | 'dialog';
  /** Opens the file dialog again. Left out where a button for that stands beside the line anyway. */
  onChoose?: () => void;
  chooseDisabled?: boolean;
  /** Where focus goes when the button that held it goes away. */
  focusAnchor?: () => HTMLElement | undefined;
}

let {view, place, onChoose, chooseDisabled = false, focusAnchor = () => undefined}: Props = $props();
const hostT = getHostServices().locale.hostT;

// The file name stands in its own isolated run: a direction character inside it must not turn the sentence around.
const NAME_MARK = '\uE000';

function aroundName(key: string, params: Record<string, string> = {}): {before: string; after: string} {
  const [before = '', after = ''] = hostT(key, {...params, filename: NAME_MARK}).split(NAME_MARK);

  return {before, after};
}

const here = $derived(view.inDialog === (place === 'dialog'));
const progressLine = $derived(aroundName('settings.plugin-manager.upload-progress'));
const errorLine = $derived(aroundName('settings.plugin-manager.upload-error', {error: view.error}));
const showProgress = $derived(here && view.sending);
const showError = $derived(here && !view.sending && view.error !== '');
let errorBox: HTMLElement | undefined = $state();
let chooseAnother: HTMLElement | undefined = $state();

// A low sheet scrolls as a whole: the line must come into view where it appears, not wait below the list. Its buttons
// take their height a moment after they are drawn, so it waits for the next frame to measure the line.
const reveal: Attachment<HTMLElement> = (node) => {
  if (place !== 'dialog' || !view.fresh) {
    return;
  }

  const frame = requestAnimationFrame(() => node.scrollIntoView?.({block: 'nearest'}));

  return () => cancelAnimationFrame(frame);
};

// The error goes (another file, its close button, the window opening) while its button holds focus: focus must not
// fall to the page body with it.
$effect.pre(() => {
  const leaving = !showError;
  const box = errorBox;

  if (leaving && box !== undefined) {
    const active = deepActiveElement();

    if (active !== null && composedContains(box, active)) {
      focusAnchor()?.focus({preventScroll: true});
    }
  }
});

function dismiss(): void {
  focusAnchor()?.focus({preventScroll: true});

  // Only the line goes: `status` may belong to an install from outside that is still running.
  view.error = '';
}

// The error appears while the person may have moved on: focus goes to its action only from the places the flow itself
// left it, so a person who is typing elsewhere is not interrupted. An error that only moved here leaves focus alone.
$effect(() => {
  if (!showError || !view.fresh || chooseAnother === undefined) {
    return;
  }

  const active = deepActiveElement();
  const anchor = focusAnchor();

  // A control inside a button's shadow root is the active one when the button holds focus.
  if (active === null || active === document.body || (anchor !== undefined && composedContains(anchor, active))) {
    void tick().then(() => (chooseAnother as HTMLElement | undefined)?.focus());
  }
});
</script>

{#if showProgress}
  <p
    class="mndw-upload__status"
    class:mndw-upload__line--dialog={place === 'dialog'}
    role={view.fresh ? 'status' : undefined}
    {@attach reveal}
  >
    <mndw-spinner
      class="mndw-upload__spinner"
      aria-hidden="true"
    ></mndw-spinner>
    <span>{progressLine.before}<bdi>{view.fileName}</bdi>{progressLine.after}</span>
  </p>
{:else if showError}
  <div
    class="mndw-alert mndw-alert--danger mndw-upload__error"
    class:mndw-upload__line--dialog={place === 'dialog'}
    bind:this={errorBox}
    {@attach reveal}
  >
    <span role={view.fresh ? 'alert' : undefined}>{errorLine.before}<bdi>{view.fileName}</bdi>{errorLine.after}</span>
    {#if onChoose !== undefined}
      <mndw-button
        bind:this={chooseAnother}
        variant="secondary"
        disabled={chooseDisabled}
        onclick={onChoose}
      >
        {hostT('settings.plugin-manager.choose-another-file')}
      </mndw-button>
    {/if}
    <mndw-button
      variant="ghost"
      onclick={dismiss}
    >
      {hostT('settings.plugin-manager.dismiss')}
    </mndw-button>
  </div>
{/if}

<style>
.mndw-upload__status {
  display: flex;
  align-items: center;
  gap: var(--mndw-space-2);
  margin: 0;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
  font-family: var(--mndw-font-sans);
  overflow-wrap: anywhere;
}

/* The line says what the spinner would: its own word stays out of the picture and out of the speech. */
.mndw-upload__spinner::part(label) {
  display: none;
}

/* Layout only. `.mndw-alert--danger` owns the box and the severity colors. */
.mndw-upload__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  font: var(--mndw-type-body);
  font-family: var(--mndw-font-sans);
}

/* A file name has no break opportunity. */
.mndw-upload__error > span {
  min-width: 0;
  overflow-wrap: anywhere;
}

/* Beside the button in the window: a short line stays on the row of the button, a long one takes a row of its own. */
.mndw-upload__line--dialog {
  flex: 1 1 auto;
  min-width: 0;
}

/* The text of the progress stands level with the text of the button. */
.mndw-upload__status.mndw-upload__line--dialog {
  align-self: center;
}
</style>
