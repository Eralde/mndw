import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import iconSpriteUrl from '../../src/icon/generated/sprite.svg?url&no-inline';
import {type MndwSwitch, deepActiveElement, defineMndwUi} from '../../src/index';

interface BeforeChangeCounters {
  before: number;
  confirmed: number;
  cancelled: number;
}

declare global {
  interface Window {
    __beforeChange: BeforeChangeCounters;
    __beforeChangeFocusedId: () => string | null;
  }
}

defineMndwUi({iconSpriteUrl});

const params = new URLSearchParams(window.location.search);
// `?focus=confirm` focuses the destructive button first, `?focus=cancel` (default) the safe one, as `danger` does.
const initialFocus = params.get('focus') === 'confirm' ? 'confirm' : 'cancel';

function required<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);

  if (!element) {
    throw new Error(`missing #${id}`);
  }

  return element as T;
}

const toggle = required<MndwSwitch>('toggle');
const dialog = required<HTMLElement>('dialog');

window.__beforeChange = {before: 0, confirmed: 0, cancelled: 0};
window.__beforeChangeFocusedId = () => {
  let node: Node | null = deepActiveElement();

  while (node) {
    if (node instanceof Element && node.id) {
      return node.id;
    }

    node = node instanceof ShadowRoot ? node.host : node.parentNode;
  }

  return null;
};

// Mirrors the host overlay guard, `swallowHeldKeyRepeat` in
// frontend/host/src/services/overlay/overlay-manager.svelte.ts: a modal ignores repeated keydowns until a fresh
// keydown arrives, so a key held on the opener cannot answer the dialog. Keep the two in step.
let armed = false;

dialog.addEventListener(
  'keydown',
  (event) => {
    if (armed) {
      return;
    }

    if (event.repeat) {
      event.preventDefault();
      event.stopPropagation();

      return;
    }

    armed = true;
  },
  true,
);

function close(): void {
  dialog.hidden = true;

  toggle.focus();
}

toggle.addEventListener(
  'mndwbeforechange',
  (event) => {
    event.preventDefault();

    window.__beforeChange.before += 1;
    dialog.hidden = false;
    armed = false;

    // The host mounts its dialog and moves focus a task later; so does this.
    setTimeout(() => required(initialFocus).focus(), 0);
  },
);

required('cancel').addEventListener(
  'click',
  () => {
    window.__beforeChange.cancelled += 1;

    close();
  },
);

required('confirm').addEventListener(
  'click',
  () => {
    window.__beforeChange.confirmed += 1;
    toggle.checked = false;

    close();
  },
);

document.documentElement.dataset.ready = 'true';
