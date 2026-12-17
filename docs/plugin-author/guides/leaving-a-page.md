# Asking before the user leaves a page

A page plugin often holds work the host knows nothing about: typed form values, a draft, a save in progress. When the
user clicks a menu item or closes the tab, that work is lost unless the page is asked first. `ctx.navigation.guard()`
lets a page say "wait", and show its own dialog before it answers.

Only page contexts have `guard`. A widget's `ctx.navigation` has no `guard` member, in types or at runtime.

## Register a guard

A guard has two optional functions. `canLeave` answers a leave inside mndw. `canUnload` answers closing or reloading
the browser tab. Give at least one of them; registering `{}` throws a `TypeError`.

```ts
import type {PagePluginContext} from '@mndw/sdk';

export function guardForm(ctx: PagePluginContext, isDirty: () => boolean): () => void {
  return ctx.navigation.guard({
    canLeave: (check) => {
      if (!isDirty()) {
        return true;
      }

      return ctx.overlay.confirm({
        title: ctx.i18n.t('leave.title'),
        message: ctx.i18n.t('leave.message'),
        confirmLabel: ctx.i18n.t('leave.leave'),
        cancelLabel: ctx.i18n.t('leave.stay'),
        signal: check.signal,
      });
    },
    canUnload: () => !isDirty(),
  });
}
```

`guard()` returns a function that removes the guard, for example once the form was saved. The host removes it too when
the context ends, so a page does not have to clean up. You may register several guards, for example one per form.
Each registration is separate, and each unregister function removes only its own.

`overlay.confirm()` is the shortest way to ask. It answers `true` for the confirm button and `false` for everything
else, which is the answer `canLeave` needs. Pass `check.signal` so the dialog closes if the host drops the question.

## When the host asks

`canLeave` is asked when the user tries to go somewhere else inside mndw:

- a menu item, or a link to the dashboard, settings, packages or another plugin's page;
- a link your own page renders from `ctx.navigation.href()`, and `ctx.navigation.navigate()` to anything but this page;
- the browser's back and forward buttons;
- logout.

It is **not** asked when:

- the target is the same page: its own child paths, `ctx.pageRoute.navigate()`, a change of query or hash;
- the host leaves without asking: the session expired and the host returned to the login screen, or the plugin was
  removed, disabled or replaced while its page was open. A check that is still pending is dropped at that point;
- the host mounts the page again (for example after `mndw dev` rebuilds the plugin);
- the tab closes or reloads. That is `canUnload`, see below.

`ctx.navigation.navigate()` keeps returning `true`, and `true` means "the host accepted the request", not "the page has
changed". A guard may still keep the user on the page. If the user presses back and stays, the host puts the address
bar back to the page that is shown. A history entry the host cannot place is let through without a question. A plain
`<a href="#section">` link inside your page makes such an entry: after it, one Back still stays on your page, but a jump
of several entries at once (the browser's history menu) leaves without asking. To jump to a section, scroll to it with
`element.scrollIntoView()`, which adds no history entry, or give it a child path (`ctx.pageRoute.navigate('/details')`),
which the host tracks.

A link that does a full browser page load, such as a link inside your own shadow root, is not seen by the host's
router. It reaches `canUnload` through the browser instead.

## What `canLeave` may answer

`canLeave(check)` returns a `MaybeAsync<boolean>`: a value, a Promise or an Observable, the rule from
[Async shapes in the context](/guides/ctx-async). The host takes the first value.

| Answer | Result |
| --- | --- |
| `true` | the user leaves, if no other guard objects |
| `false` | the user stays |
| an Observable that completes without a value | the user stays |
| anything else, including `undefined` from a missing `return` | the user stays |
| a throw, a rejected Promise or an Observable error | the host shows its own "Leave / Stay" dialog and logs the error |

Only the value `true` leaves. There is no timeout: a dialog that is never answered keeps the user on the page, and
the user can still reload the tab.

Guards are asked one at a time, in registration order, until one does not answer `true`. A guard without `canLeave`
counts as `true`. A guard registered while a check runs joins from the next check.

### The check signal

`check.signal` aborts when the host drops this check:

- the user started another leave (a different target);
- the page was removed or the session ended.

When it aborts, close your dialog and stop the work you started for this check. The host has already stopped
listening, so a late answer is ignored. The user pressing the same link again does not drop the pending check: the host
keeps it and the dialog stays open.

## Ask with your own dialog

`overlay.confirm()` has two buttons. A form usually needs three: "Save and leave", "Leave" and "Stay". Open the dialog
with `ctx.overlay.open()` and map the result to an answer. One rule keeps the mapping safe: only the `action` close
reason carries a choice the user made. Escape, a click outside, the host closing the layer, and the check signal all
mean "stay".

The helper below is plain TypeScript and works with any framework. It takes the `mount` function of
[an overlay component](/guides/frontend-lifecycle#components-in-overlays), so only that part differs per framework.

```ts
import type {LeaveCheck, OverlayMount, PagePluginContext} from '@mndw/sdk';

export type LeaveChoice = 'save' | 'leave' | 'stay';

export interface GuardedForm {
  isDirty(): boolean;
  save(): Promise<void>;
}

async function askLeaveChoice(
  ctx: PagePluginContext,
  check: LeaveCheck,
  mount: OverlayMount<LeaveChoice>,
): Promise<LeaveChoice> {
  if (check.signal.aborted) {
    return 'stay';
  }

  const session = ctx.overlay.open<LeaveChoice>({kind: 'modal', title: ctx.i18n.t('leave.title'), mount});
  const closeSession = (): void => {
    if (session.state !== 'closed') {
      session.close();
    }
  };

  check.signal.addEventListener('abort', closeSession, {once: true});

  const event = await session.closed;

  check.signal.removeEventListener('abort', closeSession);

  return event.reason === 'action' && event.result !== undefined ? event.result : 'stay';
}

export function registerLeaveGuard(
  ctx: PagePluginContext,
  form: GuardedForm,
  mount: OverlayMount<LeaveChoice>,
): () => void {
  return ctx.navigation.guard({
    canLeave: async (check) => {
      if (!form.isDirty()) {
        return true;
      }

      const choice = await askLeaveChoice(ctx, check, mount);

      if (choice === 'save') {
        await form.save();

        // A form that failed validation is still dirty, so the user stays.
        return !form.isDirty();
      }

      return choice === 'leave';
    },
    canUnload: () => !form.isDirty(),
  });
}
```

"Leave" saves nothing. "Save and leave" leaves only when the form is clean after the save. The dialog stays open
until a button, Escape, or the signal closes it.

### Svelte

The dialog component reports the choice through a callback. Put `data-overlay-initial-focus` on "Stay", the answer
that loses nothing.

```svelte
<!-- LeaveDialog.svelte -->
<script lang="ts">
import type {PluginContext} from '@mndw/sdk';

let {ctx, onchoose}: {ctx: PluginContext; onchoose: (choice: 'save' | 'leave' | 'stay') => void} = $props();
</script>

<p>{ctx.i18n.t('leave.message')}</p>
<button type="button" onclick={() => onchoose('save')}>{ctx.i18n.t('leave.save')}</button>
<button type="button" onclick={() => onchoose('leave')}>{ctx.i18n.t('leave.leave')}</button>
<button type="button" data-overlay-initial-focus onclick={() => onchoose('stay')}>{ctx.i18n.t('leave.stay')}</button>
```

```ts
import {mount, unmount} from 'svelte';
import type {OverlayMount, PluginContext} from '@mndw/sdk';
import LeaveDialog from './LeaveDialog.svelte';

type LeaveChoice = 'save' | 'leave' | 'stay';

export function mountLeaveDialog(ctx: PluginContext): OverlayMount<LeaveChoice> {
  return (target, layer) => {
    const app = mount(LeaveDialog, {target, props: {ctx, onchoose: (choice: LeaveChoice) => layer.close(choice, 'action')}});

    layer.setCleanup(() => unmount(app));
  };
}
```

The page registers the guard in `onMount` and returns the unregister function as its cleanup:

```svelte
<!-- EditPage.svelte -->
<script lang="ts">
import {onMount} from 'svelte';
import type {PagePluginContext} from '@mndw/sdk';
import {mountLeaveDialog} from './mount-leave-dialog';
import {registerLeaveGuard} from './register-leave-guard';

let {ctx}: {ctx: PagePluginContext} = $props();
let saved = $state('');
let draft = $state('');

const dirty = $derived(draft !== saved);

async function save(): Promise<void> {
  saved = draft; // send it with ctx.backend.call() first
}

onMount(() => registerLeaveGuard(ctx, {isDirty: () => dirty, save}, mountLeaveDialog(ctx)));
</script>

<input bind:value={draft} />
<button type="button" onclick={save} disabled={!dirty}>{ctx.i18n.t('edit.save')}</button>
```

### Vue

```vue
<!-- LeaveDialog.vue -->
<script setup lang="ts">
import type {PluginContext} from '@mndw/sdk';

const {ctx} = defineProps<{ctx: PluginContext}>();
const emit = defineEmits<{choose: [choice: 'save' | 'leave' | 'stay']}>();
</script>

<template>
  <p>{{ ctx.i18n.t('leave.message') }}</p>
  <button type="button" @click="emit('choose', 'save')">{{ ctx.i18n.t('leave.save') }}</button>
  <button type="button" @click="emit('choose', 'leave')">{{ ctx.i18n.t('leave.leave') }}</button>
  <button type="button" data-overlay-initial-focus @click="emit('choose', 'stay')">
    {{ ctx.i18n.t('leave.stay') }}
  </button>
</template>
```

```ts
import {createApp} from 'vue';
import type {OverlayMount, PluginContext} from '@mndw/sdk';
import LeaveDialog from './LeaveDialog.vue';

type LeaveChoice = 'save' | 'leave' | 'stay';

export function mountLeaveDialog(ctx: PluginContext): OverlayMount<LeaveChoice> {
  return (target, layer) => {
    const app = createApp(LeaveDialog, {ctx, onChoose: (choice: LeaveChoice) => layer.close(choice, 'action')});

    app.mount(target);
    layer.setCleanup(() => app.unmount());
  };
}
```

```vue
<!-- EditPage.vue -->
<script setup lang="ts">
import {computed, onMounted, onUnmounted, ref} from 'vue';
import type {PagePluginContext} from '@mndw/sdk';
import {mountLeaveDialog} from './mount-leave-dialog';
import {registerLeaveGuard} from './register-leave-guard';

const {ctx} = defineProps<{ctx: PagePluginContext}>();
const saved = ref('');
const draft = ref('');
const dirty = computed(() => draft.value !== saved.value);
let unregister: (() => void) | undefined;

async function save(): Promise<void> {
  saved.value = draft.value; // send it with ctx.backend.call() first
}

onMounted(() => {
  unregister = registerLeaveGuard(ctx, {isDirty: () => dirty.value, save}, mountLeaveDialog(ctx));
});
onUnmounted(() => unregister?.());
</script>

<template>
  <input v-model="draft" />
  <button type="button" :disabled="!dirty" @click="save">{{ ctx.i18n.t('edit.save') }}</button>
</template>
```

### Angular

Keep the state the template shows in **signals**. The host calls `canLeave` from outside Angular's zone. A plain
component field that `canLeave` or `save()` changes is not drawn afterwards, and a signal is. The block below declares
the shared helper from above instead of importing it.

```ts
import {ApplicationRef, Component, DestroyRef, InjectionToken, computed, inject, output, signal} from '@angular/core';
import type {OverlayMount, PagePluginContext} from '@mndw/sdk';
import {mountComponentInOverlay} from '@mndw/sdk/angular';

type LeaveChoice = 'save' | 'leave' | 'stay';

declare function registerLeaveGuard(
  ctx: PagePluginContext,
  form: {isDirty(): boolean; save(): Promise<void>},
  mount: OverlayMount<LeaveChoice>,
): () => void;

export const CONTEXT = new InjectionToken<PagePluginContext>('ctx');

@Component({
  selector: 'app-leave-dialog',
  standalone: true,
  template: `
    <p>{{ ctx.i18n.t('leave.message') }}</p>
    <button type="button" (click)="choose.emit('save')">{{ ctx.i18n.t('leave.save') }}</button>
    <button type="button" (click)="choose.emit('leave')">{{ ctx.i18n.t('leave.leave') }}</button>
    <button type="button" data-overlay-initial-focus (click)="choose.emit('stay')">{{ ctx.i18n.t('leave.stay') }}</button>
  `,
})
export class LeaveDialogComponent {
  protected readonly ctx = inject(CONTEXT);
  public readonly choose = output<LeaveChoice>();
}

@Component({
  selector: 'app-edit-page',
  standalone: true,
  template: `
    <input [value]="draft()" (input)="draft.set($any($event.target).value)" />
    <button type="button" [disabled]="!dirty()" (click)="save()">{{ ctx.i18n.t('edit.save') }}</button>
  `,
})
export class EditPageComponent {
  protected readonly ctx = inject(CONTEXT);
  protected readonly saved = signal('');
  protected readonly draft = signal('');
  protected readonly dirty = computed(() => this.draft() !== this.saved());

  public constructor() {
    const appRef = inject(ApplicationRef);
    const mount: OverlayMount<LeaveChoice> = (target, layer) => {
      mountComponentInOverlay({
        appRef,
        component: LeaveDialogComponent,
        target,
        layer,
        setup: (ref) => {
          const subscription = ref.instance.choose.subscribe((choice) => layer.close(choice, 'action'));

          return () => subscription.unsubscribe();
        },
      });
    };

    inject(DestroyRef).onDestroy(
      registerLeaveGuard(this.ctx, {isDirty: () => this.dirty(), save: () => this.save()}, mount),
    );
  }

  protected async save(): Promise<void> {
    this.saved.set(this.draft()); // send it with ctx.backend.call() first
  }
}
```

The dialog is mounted into the host's overlay with `mountComponentInOverlay`, which needs the `ApplicationRef`. The
page component injects it in its constructor, and the `CONTEXT` token is provided the way the rest of your Angular
plugin gets its `ctx`. See [Angular lifecycle helpers and overlays](/guides/frontend-lifecycle#angular-lifecycle-helpers-and-overlays).

## Closing or reloading the tab

`canUnload()` is for one case only: the browser tab closes or reloads. It is never asked for a leave inside mndw, and
`canLeave` is never called when the tab closes, because the page cannot wait for an answer there.

- It is synchronous and must have no side effects.
- When any guard answers `false`, the browser shows its own prompt. Its text belongs to the browser; the page cannot
  change it.
- A guard without `canUnload` never prompts. A throw counts as `true` and is logged.
- Browsers show the prompt only after the user interacted with the page.

A guard with only `canUnload` is not asked on an in-app leave: it counts as `true` there.

## Testing a guard

`createTestPluginContext({kind: 'page'})` supports `navigation.guard()`. `fixture.requestLeave()` plays "the user tries
to leave" with the same asking code as the host, and `fixture.requestUnload()` plays "the tab closes".

- `requestLeave()` resolves `true` when the user would leave and `false` when the page keeps them. An error from
  `canLeave` rejects with it; the host would show its "Leave / Stay" dialog there.
- A second `requestLeave()` while one is pending aborts the first one's `signal`, as the host does. The first one
  resolves `false`.
- `requestUnload()` returns `true` when the tab closes without a prompt and `false` when the browser would ask.
- `fixture.unmount()` drops the guards and aborts a pending check.

```ts
import type {PagePluginContext} from '@mndw/sdk';
import {createTestPluginContext} from '@mndw/sdk/testing';

declare function mountEditPage(ctx: PagePluginContext): void;
declare function typeIntoForm(text: string): void;

const fixture = createTestPluginContext({kind: 'page'});

mountEditPage(fixture.context);

await fixture.requestLeave(); // true: the form is clean, no dialog opened
fixture.requestUnload(); // true

typeIntoForm('draft');
fixture.requestUnload(); // false: the browser would ask

const leaving = fixture.requestLeave();
const [layer] = fixture.overlay.openLayers; // the page's three-button dialog

layer?.close('leave', 'action');

await leaving; // true
fixture.unmount();
```

For a page that asks with `overlay.confirm()`, preset the answer with `createTestPluginContext({kind: 'page', overlay:
{confirm: async () => false}})`.
