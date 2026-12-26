import {
  MndwCheckbox,
  MndwInput,
  MndwRadio,
  MndwRadioGroup,
  MndwSegment,
  MndwSegmented,
  MndwSelect,
  MndwSelectPanel,
  MndwSlider,
  MndwSwitch,
  defineMndwUi,
} from '@mndw/ui';
import {type App, type Component, type ComponentPublicInstance, createApp, nextTick} from 'vue';
import {afterEach, describe, expect, it} from 'vitest';
import CheckedBindings from './fixtures/CheckedBindings.vue';
import ValueBindings from './fixtures/ValueBindings.vue';

interface ValueBindingsInstance extends ComponentPublicInstance {
  text: string;
  lazyText: string;
  choice: string;
  segment: string;
  radio: string;
  level: number;
}

interface CheckedBindingsInstance extends ComponentPublicInstance {
  on: boolean;
  enabled: boolean;
  plain: boolean;
  plainEnabled: boolean;
  untyped: string;
}

interface CheckedSnapshot {
  role: string | null;
  checked: boolean;
  formValue: string;
  shadow: string;
}

const apps: App[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.unmount();
  }

  document.body.innerHTML = '';
});

function mountFixture(component: Component): {instance: ComponentPublicInstance; container: HTMLDivElement} {
  defineMndwUi();

  const container = document.createElement('div');
  const app = createApp(component);

  document.body.append(container);
  apps.push(app);

  return {instance: app.mount(container), container};
}

function find<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (element === null) {
    throw new Error(`missing ${selector}`);
  }

  return element;
}

function innerInput(element: MndwInput): HTMLInputElement {
  if (element.shadowRoot === null) {
    throw new Error('missing input shadow root');
  }

  return find<HTMLInputElement>(element.shadowRoot, 'input');
}

function snapshot(element: MndwCheckbox | MndwSwitch): CheckedSnapshot {
  return {
    role: element.getAttribute('role'),
    checked: element.checked,
    formValue: element.value,
    shadow: element.shadowRoot?.innerHTML ?? '',
  };
}

describe('Vue input element bindings', () => {
  it('round-trips mndw-input v-model through native input events', async () => {
    const {instance, container} = mountFixture(ValueBindings);
    const bindings = instance as ValueBindingsInstance;
    const input = find<MndwInput>(container, '#text');

    await input.updateComplete;

    const inner = innerInput(input);

    inner.value = 'ab';

    inner.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    await nextTick();

    expect(bindings.text).toBe('ab');

    bindings.text = 'x';

    await nextTick();
    await input.updateComplete;

    expect(input.value).toBe('x');
  });

  it('updates v-model.lazy on commit instead of each input event', async () => {
    const {instance, container} = mountFixture(ValueBindings);
    const bindings = instance as ValueBindingsInstance;
    const input = find<MndwInput>(container, '#lazy-text');

    await input.updateComplete;

    const inner = innerInput(input);

    inner.dispatchEvent(new Event('focus'));

    inner.value = 'committed';

    inner.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    await nextTick();

    expect(bindings.lazyText).toBe('start');

    inner.dispatchEvent(new Event('blur'));
    await nextTick();

    expect(bindings.lazyText).toBe('committed');
  });
});

describe('Vue selection element bindings', () => {
  it('updates select, segmented, and radio v-model from native input events', async () => {
    const {instance, container} = mountFixture(ValueBindings);
    const bindings = instance as ValueBindingsInstance;
    const select = find<MndwSelect>(container, '#choice');

    await select.updateComplete;

    const trigger = find<HTMLElement>(select.shadowRoot ?? document, '[part="trigger"]');

    trigger.click();
    await select.updateComplete;

    const panel = find<MndwSelectPanel>(document, 'mndw-select-panel');

    await panel.updateComplete;
    find<HTMLElement>(panel.shadowRoot ?? document, '[role="option"]:nth-child(2)').click();
    await nextTick();

    expect(bindings.choice).toBe('second');

    const segmented = find<MndwSegmented>(container, '#segment');

    find<MndwSegment>(segmented, '[value="week"]').click();
    await nextTick();

    expect(bindings.segment).toBe('week');

    const radioGroup = find<MndwRadioGroup>(container, '#radio');

    find<MndwRadio>(radioGroup, '[value="week"]').click();
    await nextTick();

    expect(bindings.radio).toBe('week');
  });
});

describe('Vue slider element binding', () => {
  it('coerces mndw-slider v-model.number to a number after a keyboard step', async () => {
    const {instance, container} = mountFixture(ValueBindings);
    const bindings = instance as ValueBindingsInstance;
    const slider = find<MndwSlider>(container, '#level');

    await slider.updateComplete;

    slider.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, composed: true}));
    await nextTick();

    expect(bindings.level).toBe(4);
    expect(typeof bindings.level).toBe('number');
  });
});

describe('Vue checked element bindings', () => {
  it('supports v-model when type="checkbox" and the attribute does not change either element', async () => {
    const {instance, container} = mountFixture(CheckedBindings);
    const bindings = instance as CheckedBindingsInstance;
    const checkbox = find<MndwCheckbox>(container, '#typed-checkbox');
    const switchElement = find<MndwSwitch>(container, '#typed-switch');

    checkbox.click();
    switchElement.click();
    await nextTick();

    expect(bindings.on).toBe(true);
    expect(bindings.enabled).toBe(true);

    bindings.on = false;
    bindings.enabled = false;

    await nextTick();
    await Promise.all([checkbox.updateComplete, switchElement.updateComplete]);

    expect(checkbox.checked).toBe(false);
    expect(switchElement.checked).toBe(false);

    const checkboxWithoutType = document.createElement('mndw-checkbox');
    const switchWithoutType = document.createElement('mndw-switch');

    checkboxWithoutType.checked = checkbox.checked;
    switchWithoutType.checked = switchElement.checked;

    document.body.append(checkboxWithoutType, switchWithoutType);
    await Promise.all([checkboxWithoutType.updateComplete, switchWithoutType.updateComplete]);

    expect(snapshot(checkbox)).toEqual(snapshot(checkboxWithoutType));
    expect(snapshot(switchElement)).toEqual(snapshot(switchWithoutType));
  });

  it('supports the explicit checked and change recipe on checkbox and switch', async () => {
    const {instance, container} = mountFixture(CheckedBindings);
    const bindings = instance as CheckedBindingsInstance;

    find<MndwCheckbox>(container, '#plain-checkbox').click();
    find<MndwSwitch>(container, '#plain-switch').click();
    await nextTick();

    expect(bindings.plain).toBe(true);
    expect(bindings.plainEnabled).toBe(true);
  });

  it('pins untyped v-model writing the form value without tracking checked state', async () => {
    const {instance, container} = mountFixture(CheckedBindings);
    const bindings = instance as CheckedBindingsInstance;
    const checkbox = find<MndwCheckbox>(container, '#untyped-checkbox');

    expect(checkbox.value).toBe('model-value');

    checkbox.click();
    await nextTick();

    expect(checkbox.checked).toBe(true);
    expect(bindings.untyped).toBe('model-value');
  });
});
