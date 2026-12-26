// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {MNDW_BUTTON_TAG, MndwButton} from '../button/button.js';
import {MNDW_DROPZONE_TAG, MndwDropzone} from '../dropzone/dropzone.js';
import {MNDW_ICON_TAG, MndwIcon} from '../icon/icon.js';
import {MNDW_INPUT_TAG, MndwInput} from '../input/input.js';
import {MNDW_TEXTAREA_TAG, MndwTextarea} from '../textarea/textarea.js';
import {MNDW_TOOLTIP_TAG, MndwTooltip} from '../tooltip/tooltip.js';
import {defineComponents, mount} from '../testing/index.js';

defineComponents(
  [MNDW_BUTTON_TAG, MndwButton],
  [MNDW_DROPZONE_TAG, MndwDropzone],
  [MNDW_ICON_TAG, MndwIcon],
  [MNDW_INPUT_TAG, MndwInput],
  [MNDW_TEXTAREA_TAG, MndwTextarea],
  [MNDW_TOOLTIP_TAG, MndwTooltip],
);

/** A host attribute and the value that must come out on the inner element: one row of an element's ARIA table. */
type Row = readonly [attribute: string, value: string];

const BUTTON_COPIED_ROWS: readonly Row[] = [
  ['aria-label', 'Settings'],
  ['aria-expanded', 'true'],
  ['aria-pressed', 'mixed'],
  ['aria-haspopup', 'menu'],
  ['aria-current', 'page'],
  ['aria-keyshortcuts', 'Alt+S'],
  ['aria-roledescription', 'toggle'],
  ['aria-busy', 'true'],
  ['aria-disabled', 'true'],
  ['aria-description', 'Opens the settings'],
];

const FIELD_COPIED_ROWS: readonly Row[] = [
  ['aria-keyshortcuts', 'Alt+N'],
  ['aria-roledescription', 'host name'],
  ['aria-busy', 'true'],
  ['aria-description', 'Shown in the list'],
];

function inner(element: Element, selector: string): HTMLElement {
  const found = element.shadowRoot?.querySelector<HTMLElement>(selector);

  if (!found) {
    throw new Error(`missing ${selector} in ${element.localName}`);
  }

  return found;
}

describe('<mndw-button> forwards author ARIA to the inner button', () => {
  it.each(BUTTON_COPIED_ROWS)('%s reaches the inner button and leaves with the host attribute', async (name, value) => {
    const element = await mount(`<mndw-button ${name}="${value}">Go</mndw-button>`, MNDW_BUTTON_TAG);

    await vi.waitFor(() => expect(inner(element, 'button').getAttribute(name)).toBe(value));

    element.removeAttribute(name);

    await vi.waitFor(() => expect(inner(element, 'button').hasAttribute(name)).toBe(false));
  });

  it('aria-labelledby names the inner button from the referenced text', async () => {
    const element = await mount(
      '<span id="btn-name">Open <b>settings</b></span><mndw-button aria-labelledby="btn-name">Go</mndw-button>',
      MNDW_BUTTON_TAG,
    );

    await vi.waitFor(() => expect(inner(element, 'button').getAttribute('aria-label')).toBe('Open settings'));

    element.removeAttribute('aria-labelledby');

    await vi.waitFor(() => expect(inner(element, 'button').hasAttribute('aria-label')).toBe(false));
  });

  it('aria-describedby describes the inner button and leaves with the host attribute', async () => {
    const element = await mount(
      '<span id="btn-hint">Saves the form</span><mndw-button aria-describedby="btn-hint">Go</mndw-button>',
      MNDW_BUTTON_TAG,
    );

    await vi.waitFor(() => expect(inner(element, 'button').getAttribute('aria-description')).toBe('Saves the form'));

    element.removeAttribute('aria-describedby');

    await vi.waitFor(() => expect(inner(element, 'button').hasAttribute('aria-description')).toBe(false));
  });

  it('keeps the name from the slotted content when only a description is authored', async () => {
    const element = await mount(
      '<span id="btn-hint-2">Saves the form</span><mndw-button aria-describedby="btn-hint-2">Go</mndw-button>',
      MNDW_BUTTON_TAG,
    );

    await vi.waitFor(() => expect(inner(element, 'button').hasAttribute('aria-description')).toBe(true));

    expect(inner(element, 'button').hasAttribute('aria-label')).toBe(false);
  });
});

describe('<mndw-button> follows the elements its ARIA references', () => {
  it('picks up an aria-describedby target that is added after the button', async () => {
    const element = await mount('<mndw-button aria-describedby="late-hint">Go</mndw-button>', MNDW_BUTTON_TAG);

    await element.updateComplete;

    expect(inner(element, 'button').hasAttribute('aria-description')).toBe(false);

    document.body.insertAdjacentHTML('beforeend', '<span id="late-hint">Added later</span>');

    try {
      await vi.waitFor(() => expect(inner(element, 'button').getAttribute('aria-description')).toBe('Added later'));
    } finally {
      document.getElementById('late-hint')?.remove();
    }
  });

  it('follows the text of an aria-describedby target that changes', async () => {
    const element = await mount(
      '<span id="live-hint">Before</span><mndw-button aria-describedby="live-hint">Go</mndw-button>',
      MNDW_BUTTON_TAG,
    );

    await vi.waitFor(() => expect(inner(element, 'button').getAttribute('aria-description')).toBe('Before'));

    const target = document.getElementById('live-hint');

    if (target) {
      target.textContent = 'After';
    }

    await vi.waitFor(() => expect(inner(element, 'button').getAttribute('aria-description')).toBe('After'));
  });

  it('aria-controls reaches the inner button (as elements where the browser has them, else as the attribute)', async () => {
    const element = await mount(
      '<nav id="nav-a"></nav><mndw-button aria-controls="nav-a">Go</mndw-button>',
      MNDW_BUTTON_TAG,
    );

    await vi.waitFor(() => {
      const target = inner(element, 'button') as HTMLButtonElement;

      if ('ariaControlsElements' in (target as unknown as object)) {
        expect(target.ariaControlsElements?.map((item) => item.id)).toEqual(['nav-a']);
      } else {
        expect(target.getAttribute('aria-controls')).toBe('nav-a');
      }
    });
  });
});

describe('text fields forward author ARIA to the native control', () => {
  const FIELDS = [
    ['mndw-input', 'input'],
    ['mndw-textarea', 'textarea'],
  ] as const;

  describe.each(FIELDS)('<%s>', (tag, native) => {
    it.each(FIELD_COPIED_ROWS)(
      '%s reaches the native control and leaves with the host attribute',
      async (name, value) => {
        const element = await mount(`<${tag} ${name}="${value}"></${tag}>`, tag);

        await vi.waitFor(() => expect(inner(element, native).getAttribute(name)).toBe(value));

        element.removeAttribute(name);

        await vi.waitFor(() => expect(inner(element, native).hasAttribute(name)).toBe(false));
      },
    );

    it('aria-describedby describes the native control, also when the target is added later', async () => {
      const element = await mount(`<${tag} aria-describedby="field-late-hint"></${tag}>`, tag);

      await element.updateComplete;

      expect(inner(element, native).hasAttribute('aria-description')).toBe(false);

      document.body.insertAdjacentHTML('beforeend', '<span id="field-late-hint">Added later</span>');

      try {
        await vi.waitFor(() => expect(inner(element, native).getAttribute('aria-description')).toBe('Added later'));
      } finally {
        document.getElementById('field-late-hint')?.remove();
      }
    });
  });
});

describe('<mndw-dropzone> forwards author ARIA to the zone', () => {
  it.each([...FIELD_COPIED_ROWS, ['aria-description', 'Plugin archive']] as const)(
    '%s reaches the zone and leaves with the host attribute',
    async (name, value) => {
      const element = await mount(
        `<mndw-dropzone heading="Upload" ${name}="${value}"></mndw-dropzone>`,
        MNDW_DROPZONE_TAG,
      );

      await vi.waitFor(() => expect(inner(element, '[part="zone"]').getAttribute(name)).toBe(value));

      element.removeAttribute(name);

      await vi.waitFor(() => expect(inner(element, '[part="zone"]').hasAttribute(name)).toBe(false));
    },
  );

  it('aria-describedby describes the zone and keeps its name', async () => {
    const element = await mount(
      '<span id="dz-hint">ZIP, up to 5 MB</span><mndw-dropzone heading="Upload" aria-describedby="dz-hint"></mndw-dropzone>',
      MNDW_DROPZONE_TAG,
    );

    await vi.waitFor(() =>
      expect(inner(element, '[part="zone"]').getAttribute('aria-description')).toBe('ZIP, up to 5 MB')
    );

    expect(inner(element, '[part="zone"]').getAttribute('aria-label')).toBe('Upload');
  });
});

describe('where the engine has element reflection', () => {
  const PROPERTY = 'ariaDescribedByElements';

  it('aria-describedby is set as elements on the inner button and no text is folded into the name', async () => {
    const stored = new WeakMap<object, Element[] | null>();

    Object.defineProperty(
      HTMLButtonElement.prototype,
      PROPERTY,
      {
        configurable: true,
        get(this: object) {
          return stored.get(this) ?? null;
        },
        set(this: object, value: Element[] | null) {
          stored.set(this, value);
        },
      },
    );

    try {
      const element = await mount(
        '<span id="r-hint">Saves the form</span><mndw-button aria-describedby="r-hint">Go</mndw-button>',
        MNDW_BUTTON_TAG,
      );
      const button = inner(element, 'button');

      await vi.waitFor(() => expect(stored.get(button)?.map((item) => item.id)).toEqual(['r-hint']));

      expect(button.hasAttribute('aria-description')).toBe(false);
      expect(button.hasAttribute('aria-label')).toBe(false);

      element.removeAttribute('aria-describedby');

      await vi.waitFor(() => expect(stored.get(button)).toBeNull());
    } finally {
      Reflect.deleteProperty(HTMLButtonElement.prototype, PROPERTY);
    }
  });
});

describe('where the engine has element reflection, a target added later', () => {
  it('is assigned to the inner button once it exists', async () => {
    const stored = new WeakMap<object, Element[] | null>();

    Object.defineProperty(
      HTMLButtonElement.prototype,
      'ariaControlsElements',
      {
        configurable: true,
        get(this: object) {
          return stored.get(this) ?? null;
        },
        set(this: object, value: Element[] | null) {
          stored.set(this, value);
        },
      },
    );

    try {
      const element = await mount('<mndw-button aria-controls="late-panel">Go</mndw-button>', MNDW_BUTTON_TAG);
      const button = inner(element, 'button');

      await element.updateComplete;

      expect(stored.get(button) ?? null).toBeNull();

      document.body.insertAdjacentHTML('beforeend', '<div id="late-panel"></div>');

      await vi.waitFor(() => expect(stored.get(button)?.map((item) => item.id)).toEqual(['late-panel']));
    } finally {
      Reflect.deleteProperty(HTMLButtonElement.prototype, 'ariaControlsElements');
    }
  });
});

describe('a host attribute change is part of the update', () => {
  it('<mndw-button> shows aria-expanded after `await updateComplete`, without waiting', async () => {
    const element = await mount('<mndw-button aria-expanded="false">Go</mndw-button>', MNDW_BUTTON_TAG);

    element.setAttribute('aria-expanded', 'true');
    await element.updateComplete;

    expect(inner(element, 'button').getAttribute('aria-expanded')).toBe('true');

    element.removeAttribute('aria-expanded');
    await element.updateComplete;

    expect(inner(element, 'button').hasAttribute('aria-expanded')).toBe(false);
  });

  it('<mndw-dropzone> shows aria-busy after `await updateComplete`, without waiting', async () => {
    const element = await mount('<mndw-dropzone heading="Upload"></mndw-dropzone>', MNDW_DROPZONE_TAG);

    element.setAttribute('aria-busy', 'true');
    await element.updateComplete;

    expect(inner(element, '[part="zone"]').getAttribute('aria-busy')).toBe('true');
  });
});

describe('a missing id does not wake the element until it resolves', () => {
  it('re-renders when the id appears, not on unrelated changes', async () => {
    const element = await mount('<mndw-button aria-describedby="closed-panel">Go</mndw-button>', MNDW_BUTTON_TAG);
    const requestUpdate = vi.spyOn(element, 'requestUpdate');

    await element.updateComplete;
    requestUpdate.mockClear();

    for (let index = 0; index < 5; index += 1) {
      document.body.append(document.createElement('div'));
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(requestUpdate).not.toHaveBeenCalled();

    document.body.insertAdjacentHTML('beforeend', '<div id="closed-panel">Now here</div>');

    await vi.waitFor(() => expect(requestUpdate).toHaveBeenCalled());
    await element.updateComplete;

    expect(inner(element, 'button').getAttribute('aria-description')).toBe('Now here');
  });
});

describe('ids resolve in the host\'s own tree', () => {
  function mountInShadow(markup: string): HTMLElement {
    const container = document.createElement('div');

    document.body.append(container);

    container.attachShadow({mode: 'open'}).innerHTML = markup;

    const button = container.shadowRoot?.querySelector<HTMLElement>('mndw-button');

    if (!button) {
      throw new Error('missing button');
    }

    return button;
  }

  it('finds a target in the same shadow root', async () => {
    document.body.innerHTML = '';

    const button = mountInShadow(
      '<span id="scoped">In the shadow</span><mndw-button aria-describedby="scoped">Go</mndw-button>',
    );

    await (button as MndwButton).updateComplete;

    await vi.waitFor(() => expect(inner(button, 'button').getAttribute('aria-description')).toBe('In the shadow'));
  });

  it('does not find a target that is only in the document', async () => {
    document.body.innerHTML = '<span id="outside">In the document</span>';

    const button = mountInShadow('<mndw-button aria-describedby="outside">Go</mndw-button>');

    await (button as MndwButton).updateComplete;
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(inner(button, 'button').hasAttribute('aria-description')).toBe(false);
  });
});

describe('text from a target with a shadow root', () => {
  it('leaves out style, script and template content', async () => {
    document.body.innerHTML = '<div id="rich"></div><mndw-button aria-describedby="rich">Go</mndw-button>';

    const shadow = document.getElementById('rich')?.attachShadow({mode: 'open'});

    shadow?.replaceChildren(
      Object.assign(document.createElement('style'), {textContent: '.a { color: red; }'}),
      Object.assign(document.createElement('script'), {textContent: 'var a = 1;'}),
      document.createTextNode('Visible'),
    );

    const button = document.querySelector<MndwButton>('mndw-button');

    if (!button) {
      throw new Error('missing button');
    }

    await button.updateComplete;
    button.requestUpdate();
    await button.updateComplete;

    expect(inner(button, 'button').getAttribute('aria-description')).toBe('Visible');
  });
});

describe('a tooltip as the target describes its trigger by its own text', () => {
  it('<mndw-button> is described by the tooltip text, not by its own content', async () => {
    const tooltip = await mount(
      '<mndw-tooltip text="Restarts the device immediately"><mndw-button>Restart</mndw-button></mndw-tooltip>',
      MNDW_TOOLTIP_TAG,
    );
    const button = tooltip.querySelector<MndwButton>('mndw-button');

    if (!button) {
      throw new Error('missing button');
    }

    await vi.waitFor(() => expect(button.getAttribute('aria-describedby')).toBe(`${tooltip.id}-description`));
    await vi.waitFor(() =>
      expect(inner(button, 'button').getAttribute('aria-description')).toBe('Restarts the device immediately')
    );
  });

  it('<mndw-input> is described by the tooltip text', async () => {
    const tooltip = await mount(
      '<mndw-tooltip text="Letters and digits only"><mndw-input></mndw-input></mndw-tooltip>',
      MNDW_TOOLTIP_TAG,
    );
    const input = tooltip.querySelector<MndwInput>('mndw-input');

    if (!input) {
      throw new Error('missing input');
    }

    await vi.waitFor(() =>
      expect(inner(input, 'input').getAttribute('aria-description')).toBe('Letters and digits only')
    );
  });
});
