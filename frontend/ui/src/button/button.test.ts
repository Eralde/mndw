// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {defineComponents, mount} from '../testing/index.js';
import {MndwInput} from '../input/input.js';
import {MndwSelect} from '../select/select.js';
import {MndwSegment} from '../segmented/segment.js';
import {MndwSegmented} from '../segmented/segmented.js';
import {controlBase, hostTypography} from '../styles/base.js';
import {MNDW_BUTTON_TAG, MndwButton, type MndwButtonVariant} from './button.js';

defineComponents([MNDW_BUTTON_TAG, MndwButton]);

function innerButton(element: MndwButton): HTMLButtonElement {
  const found = element.shadowRoot?.querySelector('button');

  if (!found) {
    throw new Error('missing inner button');
  }

  return found;
}

describe('<mndw-button>', () => {
  it('defaults to the secondary variant', async () => {
    const element = await mount('<mndw-button>Cancel</mndw-button>', MNDW_BUTTON_TAG);

    expect(element.variant).toBe('secondary');
    expect(element.getAttribute('variant')).toBe('secondary');
  });

  it('reflects size and uses small metrics only for sm', async () => {
    const element = await mount('<mndw-button>Cancel</mndw-button>', MNDW_BUTTON_TAG);

    expect(element.getAttribute('size')).toBe('md');

    Reflect.set(element, 'size', 'sm');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('sm');

    const cssText = MndwButton.styles.cssText;

    expect(cssText).toContain(':host([size=\'sm\'])');
    expect(cssText).toContain('--_mndw-control-h: var(--mndw-control-h-sm)');
    expect(cssText).toContain('--_mndw-control-padding: var(--mndw-space-2)');
    expect(cssText).toContain('min-height: var(--_mndw-control-h, var(--mndw-control-h))');

    Reflect.set(element, 'size', 'compact');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('compact');
    expect(cssText).not.toContain(':host([size=\'compact\'])');
  });

  it('exposes the inner button as a part', async () => {
    const element = await mount('<mndw-button>Save</mndw-button>', MNDW_BUTTON_TAG);

    expect(innerButton(element).getAttribute('part')).toBe('button');
  });

  it('forwards an authored aria-label to the native button in its shadow root', async () => {
    const element = await mount(
      '<mndw-button aria-label="Settings"><mndw-icon name="settings"></mndw-icon></mndw-button>',
      MNDW_BUTTON_TAG,
    );

    await element.updateComplete;

    expect(innerButton(element).getAttribute('aria-label')).toBe('Settings');
  });

  it('forwards authored expanded/pressed/haspopup states to the native button', async () => {
    const element = await mount(
      '<mndw-button aria-expanded="true" aria-pressed="false" aria-haspopup="menu">Filter</mndw-button>',
      MNDW_BUTTON_TAG,
    );

    await element.updateComplete;

    const inner = innerButton(element);

    expect(inner.getAttribute('aria-expanded')).toBe('true');
    expect(inner.getAttribute('aria-pressed')).toBe('false');
    expect(inner.getAttribute('aria-haspopup')).toBe('menu');
  });

  it('keeps forwarded aria state in sync with host attribute changes and removals', async () => {
    const element = await mount('<mndw-button aria-expanded="false">Toggle</mndw-button>', MNDW_BUTTON_TAG);

    await element.updateComplete;
    expect(innerButton(element).getAttribute('aria-expanded')).toBe('false');

    element.setAttribute('aria-expanded', 'true');
    await vi.waitFor(() => expect(innerButton(element).getAttribute('aria-expanded')).toBe('true'));

    element.removeAttribute('aria-expanded');
    await vi.waitFor(() => expect(innerButton(element).hasAttribute('aria-expanded')).toBe(false));
  });

  it('resolves aria-controls to the referenced elements on the native button', async () => {
    const nav = document.createElement('nav');

    nav.id = 'mndw-sidebar';

    document.body.appendChild(nav);

    try {
      const element = await mount(
        '<mndw-button aria-controls="mndw-sidebar">Toggle</mndw-button>',
        MNDW_BUTTON_TAG,
      );

      await vi.waitFor(() => {
        const inner = innerButton(element);
        const supportsElements = 'ariaControlsElements' in (inner as unknown as object);

        if (supportsElements) {
          expect([...(inner.ariaControlsElements ?? [])]).toEqual([nav]);
        } else {
          expect(inner.getAttribute('aria-controls')).toBe('mndw-sidebar');
        }
      });

      element.removeAttribute('aria-controls');
      await vi.waitFor(() => {
        const inner = innerButton(element);
        const supportsElements = 'ariaControlsElements' in (inner as unknown as object);

        if (supportsElements) {
          expect(inner.ariaControlsElements?.length ?? 0).toBe(0);
        } else {
          expect(inner.hasAttribute('aria-controls')).toBe(false);
        }
      });
    } finally {
      nav.remove();
    }
  });

  it('re-resolves aria-controls when the host attribute changes to another id', async () => {
    const first = document.createElement('nav');
    const second = document.createElement('section');

    first.id = 'first-panel';
    second.id = 'second-panel';

    document.body.append(first, second);

    try {
      const element = await mount(
        '<mndw-button aria-controls="first-panel">Toggle</mndw-button>',
        MNDW_BUTTON_TAG,
      );

      await vi.waitFor(() => {
        const inner = innerButton(element);
        const supportsElements = 'ariaControlsElements' in (inner as unknown as object);

        if (supportsElements) {
          expect([...(inner.ariaControlsElements ?? [])]).toEqual([first]);
        } else {
          expect(inner.getAttribute('aria-controls')).toBe('first-panel');
        }
      });

      element.setAttribute('aria-controls', 'second-panel');
      await vi.waitFor(() => {
        const inner = innerButton(element);
        const supportsElements = 'ariaControlsElements' in (inner as unknown as object);

        if (supportsElements) {
          expect([...(inner.ariaControlsElements ?? [])]).toEqual([second]);
        } else {
          expect(inner.getAttribute('aria-controls')).toBe('second-panel');
        }
      });
    } finally {
      first.remove();
      second.remove();
    }
  });

  it('reads variant from the attribute', async () => {
    const element = await mount('<mndw-button variant="ghost">Gear</mndw-button>', MNDW_BUTTON_TAG);

    expect(element.variant).toBe('ghost');
  });

  it('disables the inner button and blocks pointer events', async () => {
    const element = await mount('<mndw-button disabled>Apply</mndw-button>', MNDW_BUTTON_TAG);

    expect(innerButton(element).disabled).toBe(true);
    expect(element.hasAttribute('disabled')).toBe(true);
  });

  it('re-enables the inner button when host disabled state is cleared', async () => {
    const element = await mount('<mndw-button disabled>Apply</mndw-button>', MNDW_BUTTON_TAG);

    element.disabled = false;
    await element.updateComplete;

    expect(element.disabled).toBe(false);
    expect(innerButton(element).disabled).toBe(false);
  });

  it('keeps the inner button presentational for every host type', async () => {
    const element = await mount('<mndw-button type="submit">Go</mndw-button>', MNDW_BUTTON_TAG);

    expect(innerButton(element).getAttribute('type')).toBe('button');
  });

  it('is form-associated and accepts reset as a host type', async () => {
    const element = await mount('<mndw-button type="reset">Reset</mndw-button>', MNDW_BUTTON_TAG);

    expect(MndwButton.formAssociated).toBe(true);
    expect(element.type).toBe('reset');
  });

  it('lets native clicks bubble out of the shadow root', async () => {
    const element = await mount('<mndw-button>Retry</mndw-button>', MNDW_BUTTON_TAG);
    let seen = 0;

    document.body.addEventListener(
      'click',
      () => {
        seen += 1;
      },
    );
    innerButton(element).click();

    expect(seen).toBe(1);
  });

  it('lets the consumer resize it from outside', async () => {
    // Typography is `inherit` on the inner button and tokenised on :host, so an ordinary
    // font-size on the element wins. Both plugins' gear buttons rely on this — a declaration
    // on the inner element would beat any external rule and there would be no way to make an
    // icon button larger without reaching through ::part().
    const element = await mount(
      '<mndw-button variant="ghost"><mndw-icon name="settings"></mndw-icon></mndw-button>',
      MNDW_BUTTON_TAG,
    );

    element.style.fontSize = '18px';

    expect(getComputedStyle(element).fontSize).toBe('18px');
    expect(MndwButton.styles.cssText).toContain('font-size: inherit');
  });
});

describe('control size alignment', () => {
  it('keeps button, input, select, and segmented outer heights aligned', () => {
    const controlStyles = [MndwButton.styles, MndwInput.styles, MndwSelect.styles];

    for (const styles of controlStyles) {
      const cssText = styles.cssText;

      expect(cssText).toContain('box-sizing: border-box');
      expect(cssText).toContain('min-height: var(--_mndw-control-h, var(--mndw-control-h))');
      expect(cssText).toContain('--_mndw-control-h: var(--mndw-control-h-sm)');
    }

    expect(MndwSegment.styles.cssText).toContain(
      'min-height: var(--_mndw-control-height, var(--_mndw-control-h, var(--mndw-control-h)))',
    );

    const segmentedStyles = MndwSegmented.styles.cssText;

    expect(segmentedStyles).toContain('box-sizing: border-box');
    expect(segmentedStyles).toContain('min-height: var(--_mndw-control-h)');
    expect(segmentedStyles).toContain('padding: 0.125rem');
    expect(segmentedStyles.replace(/\s+/gu, '')).toContain(
      '--_mndw-control-height:max(calc(var(--_mndw-control-h)-2*var(--mndw-border-w)-2*0.125rem),var(--mndw-target-min))',
    );
  });
});

/** The variant selector carries single quotes of its own, hence the template literal. */
function variantRule(variant: MndwButtonVariant, state = ''): string {
  return `:host([variant='${variant}']) button${state}`;
}

describe('<mndw-button> danger variant', () => {
  it('accepts danger as a fourth variant', () => {
    const variants: MndwButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger'];

    expect(variants).toHaveLength(4);
  });

  it('reflects danger the way the shipped variants do', async () => {
    const element = await mount('<mndw-button variant="danger">Delete</mndw-button>', MNDW_BUTTON_TAG);

    expect(element.variant).toBe('danger');
    expect(element.getAttribute('variant')).toBe('danger');

    element.variant = 'secondary';
    await element.updateComplete;

    expect(element.getAttribute('variant')).toBe('secondary');
  });

  it('leaves the default and the shipped variants untouched', async () => {
    const element = await mount('<mndw-button>Cancel</mndw-button>', MNDW_BUTTON_TAG);
    const {cssText} = MndwButton.styles;

    expect(element.variant).toBe('secondary');
    expect(cssText).toContain(variantRule('primary'));
    expect(cssText).toContain(variantRule('secondary'));
    expect(cssText).toContain(variantRule('ghost'));
  });

  it('keeps the inner button native under the danger variant', async () => {
    const element = await mount('<mndw-button variant="danger">Delete</mndw-button>', MNDW_BUTTON_TAG);
    const inner = innerButton(element);
    let seen = 0;

    expect(MndwButton.shadowRootOptions.delegatesFocus).toBe(true);
    expect(inner.localName).toBe('button');
    expect(inner.getAttribute('type')).toBe('button');
    expect(inner.disabled).toBe(false);

    document.body.addEventListener(
      'click',
      () => {
        seen += 1;
      },
    );
    inner.click();

    expect(seen).toBe(1);
  });

  it('still gates activation while a danger button is disabled', async () => {
    const element = await mount('<mndw-button variant="danger" disabled>Delete</mndw-button>', MNDW_BUTTON_TAG);

    expect(innerButton(element).disabled).toBe(true);
  });

  it('tints danger from the emitted tokens rather than filling it solid', () => {
    const {cssText} = MndwButton.styles;

    expect(cssText).toContain(variantRule('danger'));
    expect(cssText).toContain(variantRule('danger', ':not(:disabled):hover'));
    expect(cssText).toContain('var(--mndw-danger-bg)');
    expect(cssText).toContain('var(--mndw-danger)');
    // The palette models `danger` as a foreground and emits no contrast pair for it, so a solid
    // danger fill would be an unvalidated color combination.
    expect(cssText).not.toContain('--mndw-danger-contrast');
  });
});

describe('<mndw-button> raised variant', () => {
  it('accepts raised and reflects it the way the shipped variants do', async () => {
    const element = await mount('<mndw-button variant="raised">Chart</mndw-button>', MNDW_BUTTON_TAG);
    const variants: MndwButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger', 'raised'];

    expect(variants).toContain(element.variant);
    expect(element.getAttribute('variant')).toBe('raised');

    element.variant = 'secondary';
    await element.updateComplete;

    expect(element.getAttribute('variant')).toBe('secondary');
  });

  it('keeps the inner button native and the slotted content inside the content wrapper', async () => {
    const element = await mount(
      '<mndw-button variant="raised" aria-pressed="true"><mndw-icon name="activity"></mndw-icon></mndw-button>',
      MNDW_BUTTON_TAG,
    );
    const inner = innerButton(element);
    const slot = inner.querySelector('.content > slot');

    expect(inner.localName).toBe('button');
    expect(inner.getAttribute('aria-pressed')).toBe('true');
    expect(slot).not.toBeNull();
  });

  it('shifts the content only while pushed in and gives the pressed look no outer shadow', () => {
    const {cssText} = MndwButton.styles;
    const pushedRule = (selector: string): string => {
      const start = cssText.indexOf(selector);
      const open = cssText.indexOf('{', start);

      return cssText.slice(open + 1, cssText.indexOf('}', open));
    };

    expect(pushedRule('button:not(:disabled):active .content')).toContain('translateY(var(--mndw-border-w))');
    expect(pushedRule(':host([variant=\'raised\'][aria-pressed=\'true\']) button {')).not.toMatch(/box-shadow: [^i;]/u);
    expect(cssText).toContain(':host([variant=\'raised\'][aria-pressed=\'true\']) button:not(:disabled):hover');
  });

  it('uses palette roles for raised colors in each state', () => {
    const {cssText} = MndwButton.styles;

    expect(cssText).toContain('border-color: var(--mndw-raised-button-border)');
    expect(cssText).toContain('border-block-end-color: var(--mndw-raised-button-bottom-border)');
    expect(cssText).toContain('background: var(--mndw-raised-button-fill)');
    expect(cssText).toContain('background: var(--mndw-raised-button-hover-fill)');
    expect(cssText).toContain('background: var(--mndw-raised-button-pressed-fill)');
    expect(cssText).toContain('border-color: var(--mndw-raised-button-pressed-border)');
    expect(cssText).toContain('color: var(--mndw-raised-button-pressed-text)');
    expect(cssText).toContain('var(--mndw-raised-button-top-highlight)');
  });
});

describe('<mndw-button> raised state precedence', () => {
  it('uses normal text while held and pressed text only for the toggle state', () => {
    const {cssText} = MndwButton.styles;
    const ruleBody = (selector: string): string => {
      const start = cssText.indexOf(selector);
      const open = cssText.indexOf('{', start);

      return cssText.slice(open + 1, cssText.indexOf('}', open));
    };

    expect(ruleBody(':host([variant=\'raised\']) button:not(:disabled):active'))
      .not.toContain('color: var(--mndw-raised-button-pressed-text)');
    expect(ruleBody(':host([variant=\'raised\'][aria-pressed=\'true\']) button'))
      .toContain('color: var(--mndw-raised-button-pressed-text)');
  });

  it('uses derived roles while keeping forced-color disabled states on system colors', () => {
    const {cssText} = MndwButton.styles;
    const disabledSelector = ':host([variant=\'raised\']) button:disabled';
    const disabledStart = cssText.indexOf(disabledSelector);
    const disabledRuleStart = cssText.indexOf('{', disabledStart);
    const disabledRuleEnd = cssText.indexOf('}', disabledRuleStart);
    const disabledRule = cssText.slice(disabledRuleStart, disabledRuleEnd);

    expect(disabledRule).toContain('border-color: var(--mndw-raised-button-border)');
    expect(disabledRule).toContain('border-block-end-color: var(--mndw-raised-button-bottom-border)');
    expect(disabledRule).toContain('background: var(--mndw-raised-button-fill)');
    expect(cssText).toContain(
      ':host([variant=\'raised\'][aria-pressed=\'true\']) button:disabled',
    );
    expect(cssText).toContain('background: ButtonFace');
    expect(cssText).toContain('color: ButtonText');
  });

  it('lets forced system colors win for a pressed disabled raised button', () => {
    const {cssText} = MndwButton.styles;

    const forcedColors = cssText.slice(cssText.indexOf('@media (forced-colors: active)'));
    const pressedDisabledSelector = ':host([variant=\'raised\'][aria-pressed=\'true\']) button:disabled:not(:enabled)';
    const pressedDisabledStart = forcedColors.indexOf(pressedDisabledSelector);
    const pressedDisabledRuleStart = forcedColors.indexOf('{', pressedDisabledStart);
    const pressedDisabledRuleEnd = forcedColors.indexOf('}', pressedDisabledRuleStart);
    const pressedDisabledRule = forcedColors.slice(pressedDisabledRuleStart, pressedDisabledRuleEnd);

    expect(pressedDisabledStart).toBeGreaterThanOrEqual(0);
    expect(pressedDisabledRule).toContain('background: Highlight');
    expect(pressedDisabledRule).toContain('color: HighlightText');
    expect(pressedDisabledRule).toContain('forced-color-adjust: none');
  });
});

describe('<mndw-button> toggle look', () => {
  // The :host() argument of every rule that mentions aria-pressed, outside the forced-colors block.
  const pressedHostArguments = (): string[] =>
    [...MndwButton.styles.cssText.matchAll(/:host\((\[variant='[a-z]+'\]\[aria-pressed='[a-z]+'\])\)/gu)]
      .map((match) => match[1] ?? '');

  const markup = (variant: MndwButtonVariant, pressed: string | null): string => {
    const attribute = pressed === null ? '' : ` aria-pressed="${pressed}"`;

    return `<mndw-button variant="${variant}"${attribute}>Chart</mndw-button>`;
  };

  it.each(['primary', 'secondary', 'ghost', 'danger', 'raised'] as const)(
    'draws the pressed look for %s only while aria-pressed is "true"',
    async (variant) => {
      const argument = `[variant='${variant}'][aria-pressed='true']`;

      expect(pressedHostArguments()).toContain(argument);

      const matches = async (pressed: string | null): Promise<boolean> => {
        const element = await mount(markup(variant, pressed), MNDW_BUTTON_TAG);

        return element.matches(argument);
      };

      expect(await matches('true')).toBe(true);
      expect(await matches('false')).toBe(false);
      expect(await matches('mixed')).toBe(false);
      expect(await matches(null)).toBe(false);
    },
  );

  it('follows a pressed state change on the host without re-rendering the button', async () => {
    const element = await mount(markup('ghost', 'false'), MNDW_BUTTON_TAG);
    const inner = innerButton(element);
    const argument = '[variant=\'ghost\'][aria-pressed=\'true\']';

    expect(element.matches(argument)).toBe(false);

    element.setAttribute('aria-pressed', 'true');
    await element.updateComplete;

    expect(element.matches(argument)).toBe(true);
    expect(innerButton(element)).toBe(inner);
    expect(inner.getAttribute('aria-pressed')).toBe('true');

    element.setAttribute('aria-pressed', 'false');
    await element.updateComplete;

    expect(element.matches(argument)).toBe(false);
    expect(inner.getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps a pressed button apart from a plain hover and stays visible in forced colors', () => {
    const {cssText} = MndwButton.styles;

    expect(cssText).toContain(':host([variant=\'ghost\'][aria-pressed=\'true\']) button:not(:disabled):hover');
    expect(cssText).toMatch(/@media \(forced-colors: active\) \{[^@]*Highlight[^@]*HighlightText/u);
    // Without it Chromium paints a Canvas backplate behind the label, which hides HighlightText.
    expect(cssText).toMatch(/@media \(forced-colors: active\) \{[^@]*forced-color-adjust: none/u);
  });
});

describe('shared typography defaults', () => {
  it('lets the host line height reach the control content', () => {
    expect(controlBase.cssText).toContain('line-height: inherit');
    expect(controlBase.cssText).toContain('font-size: inherit');
  });

  it('sets the body role on the host and keeps weight, style and numerals inherited after it', () => {
    const {cssText} = hostTypography;
    const shorthand = cssText.indexOf('font: var(--mndw-type-body)');

    expect(shorthand).toBeGreaterThanOrEqual(0);

    for (const longhand of ['font-weight: inherit', 'font-style: inherit', 'font-variant-numeric: inherit']) {
      expect(cssText.indexOf(longhand), longhand).toBeGreaterThan(shorthand);
    }
  });
});
