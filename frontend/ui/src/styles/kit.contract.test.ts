// @vitest-environment happy-dom
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import * as ui from '../index.js';
import {TOKENS_REQUIRED} from '../tokens-required.js';

const TOKEN_REFERENCE = /var\(\s*(--mndw-[a-z0-9-]+)([^)]*)\)/g;

const ROLES = ['heading-1', 'heading-2', 'heading-3', 'body', 'caption', 'micro', 'metric'] as const;

const CLASS_NAME_SOURCE = /\.(mndw-[a-z0-9-]+)/gu;

// <mndw-field> styles itself with this class, so it is the one allowed class/element name overlap.
const INTERNAL_CLASSES = new Set(['mndw-field']);

// Proves the tag source is populated, so the rule cannot pass with an empty element set.
const KNOWN_ELEMENT_TAGS = [
  'mndw-empty-state',
  'mndw-field',
  'mndw-progress',
  'mndw-spinner',
  'mndw-status-dot',
  'mndw-table',
] as const;

const ruleBody = (css: string, selector: string): string => {
  return css.match(new RegExp(`${selector.replace('.', '\\.')} \\{([^}]*)\\}`, 'u'))?.[1].trim() ?? '';
};

/** BEM block name, so a modifier alone cannot outlive the base class check. */
const blockName = (className: string): string => className.replace(/(?:--|__).*$/u, '');

const exportedElementTags = (): Set<string> => {
  const tags = new Set<string>();

  for (const [name, value] of Object.entries(ui)) {
    if (name.startsWith('MNDW_') && name.endsWith('_TAG') && typeof value === 'string') {
      tags.add(value);
    }
  }

  return tags;
};

const contracts = [
  {
    selector: '.mndw-alert',
    markup: 'alert with title/body and --danger|--success|--warning|--info modifiers; consumer-owned role and [hidden]',
  },
  {
    selector: '.mndw-alert__title',
    markup: 'alert title child',
  },
  {
    selector: '.mndw-alert__body',
    markup: 'alert body child',
  },
  {
    selector: '.mndw-alert--danger',
    markup: 'danger alert modifier',
  },
  {
    selector: '.mndw-alert--success',
    markup: 'success alert modifier',
  },
  {
    selector: '.mndw-alert--warning',
    markup: 'warning alert modifier',
  },
  {
    selector: '.mndw-alert--info',
    markup: 'info alert modifier',
  },
  {
    selector: '.mndw-badge',
    markup: 'inline state text with a tone-colored dot; no injected role',
  },
  {
    selector: '.mndw-badge.mndw-badge--plain',
    markup: 'muted caption text for information that is not a state; no dot or box',
  },
  {
    selector: '.mndw-badge--danger',
    markup: 'danger badge modifier',
  },
  {
    selector: '.mndw-badge--success',
    markup: 'success badge modifier',
  },
  {
    selector: '.mndw-badge--warning',
    markup: 'warning badge modifier',
  },
  {
    selector: '.mndw-badge--info',
    markup: 'info badge modifier',
  },
  {
    selector: '.mndw-field',
    markup: 'internal: <mndw-field> adds this class to itself around its label/hint/error children',
  },
  {
    selector: '.mndw-field__label',
    markup: 'internal: label <mndw-field> creates',
  },
  {
    selector: '.mndw-field__required',
    markup: 'internal: asterisk <mndw-field required> adds to its label, in the danger color',
  },
  {
    selector: '.mndw-field__hint',
    markup: 'internal: hint <mndw-field> creates',
  },
  {
    selector: '.mndw-field__error',
    markup: 'internal: error <mndw-field> creates with role=alert and control aria wiring',
  },
  {
    selector: '.mndw-subfields',
    markup:
      'fieldset or role=group right after the control its fields belong to; consumer-owned aria-label and disabled state',
  },
  {
    selector: '.mndw-switch-note',
    markup:
      'text a page puts right after a <mndw-switch layout="responsive">; on a narrow screen it ends before the track',
  },
  {
    selector: '.mndw-link',
    markup: 'native <a> text link with hover and :focus-visible states; consumer-owned href and navigation',
  },
  {
    selector: '.mndw-simple-table',
    markup: 'native simple table with caption, thead, tbody, tr, th, and td children',
  },
  {
    selector: '.mndw-simple-table--sticky-head',
    markup: 'opt-in sticky header modifier using --mndw-table-sticky-top',
  },
  {
    selector: '.mndw-simple-table thead',
    markup: 'semantic simple-table header styling',
  },
  {
    selector: '.mndw-simple-table th',
    markup: 'semantic simple-table header-cell styling',
  },
  {
    selector: '.mndw-simple-table td',
    markup: 'semantic simple-table data-cell styling',
  },
  {
    selector: '.mndw-simple-table tr',
    markup: 'semantic simple-table row styling',
  },
  {
    selector: '.mndw-scrollbar',
    markup: 'scroll fallback class on a <textarea> or a third-party scroller; the drawn bar is <mndw-scroll-area>',
  },
  ...ROLES.map((role) => {
    return {selector: `.mndw-type-${role}`, markup: `${role} typography role class`};
  }),
  {
    selector: '.mndw-type-mono',
    markup: 'monospace modifier; follows the role classes',
  },
  {
    selector: '.mndw-type-numeric',
    markup: 'tabular figures modifier; follows the role classes',
  },
  {
    selector: '[aria-sort]',
    markup: 'consumer-owned runtime sort state styling',
  },
  {
    selector: '[hidden]',
    markup: 'native runtime visibility state; no state class',
  },
] as const;

describe('kit.css class contract', () => {
  it.each(contracts)('$selector — $markup', async ({selector}) => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');

    expect(css).toContain(selector);
  });

  it('does not publish the retired spinner, status-dot, empty-state, card, or toolbar classes', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');

    expect(css).not.toMatch(/\.mndw-(?:spinner|status-dot|empty|card|toolbar)(?:\b|--)/u);
  });

  it('uses declared design tokens without raw colors or var fallbacks', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const required = new Set<string>(TOKENS_REQUIRED);
    const undeclared: string[] = [];

    for (const match of css.matchAll(TOKEN_REFERENCE)) {
      const token = match[1];
      const kitLocalPeriod = token === '--mndw-spinner-period';

      if (!required.has(token) && !kitLocalPeriod) {
        undeclared.push(token);
      }

      if (token === '--mndw-spinner-period') {
        expect(match[2]).toBe(', 900ms');
        continue;
      }

      expect(match[2]).not.toContain(',');
    }

    expect(undeclared).toEqual([]);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}/i);
    expect(css).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/i);
  });

  it('lays switch fields out as a compact wrapping flex row while keeping messages below', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const switchLayout =
      css.match(/mndw-field:has\(> mndw-switch\),\s*\.mndw-field:has\(> mndw-switch\)\s*\{([^}]*)\}/u)?.[1] ?? '';
    const switchMessages = css.match(
      /mndw-field:has\(> mndw-switch\) > \.mndw-field__hint,\s*mndw-field:has\(> mndw-switch\) > \.mndw-field__error,\s*\.mndw-field:has\(> mndw-switch\) > \.mndw-field__hint,\s*\.mndw-field:has\(> mndw-switch\) > \.mndw-field__error\s*\{([^}]*)\}/u,
    )?.[1] ?? '';

    expect(switchLayout).toMatch(/display:\s*flex/u);
    expect(switchLayout).toMatch(/flex-flow:\s*row\s+wrap/u);
    expect(switchLayout).toMatch(/gap:\s*var\(--mndw-space-2\)/u);
    expect(switchLayout).not.toMatch(/space-between/u);
    expect(switchMessages).toMatch(/flex:\s*0\s+0\s+100%/u);
  });
});

describe('kit.css element names', () => {
  it('declares no class that shares a name with a custom element', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const tags = exportedElementTags();

    for (const tag of KNOWN_ELEMENT_TAGS) {
      expect(tags.has(tag), tag).toBe(true);
    }

    const shared = [...css.matchAll(CLASS_NAME_SOURCE)]
      .map((match) => blockName(match[1]))
      .filter((className) => tags.has(className) && !INTERNAL_CLASSES.has(className));

    expect(shared).toEqual([]);
  });
});

describe('typography role classes', () => {
  it.each(ROLES)('.mndw-type-%s sets the whole role and nothing else', async (role) => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const expected = role === 'metric'
      ? 'font: var(--mndw-type-metric);\n  font-variant-numeric: tabular-nums;'
      : `font: var(--mndw-type-${role});`;

    expect(ruleBody(css, `.mndw-type-${role}`)).toBe(expected);
  });

  it('sets family and tabular figures in modifiers declared after every role', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');

    expect(ruleBody(css, '.mndw-type-mono')).toBe('font-family: var(--mndw-font-mono);');
    expect(ruleBody(css, '.mndw-type-numeric')).toBe('font-variant-numeric: tabular-nums;');

    // The `font` shorthand resets family and tabular figures, so the modifiers must win by source order.
    const lastRole = Math.max(...ROLES.map((role) => css.indexOf(`.mndw-type-${role} {`)));

    expect(css.indexOf('.mndw-type-mono {')).toBeGreaterThan(lastRole);
    expect(css.indexOf('.mndw-type-numeric {')).toBeGreaterThan(lastRole);
  });
});

describe('mndw-link contract', () => {
  it('keeps links readable with text color, underline, hover, and focus ring', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const link = css.match(/\.mndw-link \{[^}]*\}/u)?.[0] ?? '';
    const hover = css.match(/\.mndw-link:hover \{[^}]*\}/u)?.[0] ?? '';

    expect(link).toMatch(/color:\s*var\(--mndw-text\)/u);
    expect(link).toMatch(/text-decoration:\s*underline/u);
    expect(hover).toMatch(/text-decoration-thickness:\s*0\.125rem/u);
    expect(hover).not.toMatch(/(?:^|\s)color:/u);
    expect(css).toMatch(
      /\.mndw-link:focus-visible \{[^}]*outline:\s*var\(--mndw-focus-w\) solid var\(--mndw-focus-ring\)/u,
    );
  });
});

describe('mndw-badge contract', () => {
  it('shows state with a fixed dot and uses muted plain text for information', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const badge = ruleBody(css, '.mndw-badge');
    const dot = ruleBody(css, '.mndw-badge::before');
    const plain = ruleBody(css, '.mndw-badge.mndw-badge--plain');

    expect(badge).toMatch(/color:\s*var\(--mndw-text\)/u);
    expect(badge).toMatch(/font:\s*var\(--mndw-type-caption\)/u);
    expect(badge).toMatch(/fill:\s*currentcolor/u);
    expect(badge).not.toMatch(/border|background|padding|border-radius|font-weight/u);
    expect(dot).toMatch(/display:\s*inline-block/u);
    // Without a flex row the second line of a wrapped text starts under the dot.
    expect(badge).toMatch(/display:\s*inline-flex/u);
    expect(badge).toMatch(/align-items:\s*baseline/u);
    expect(dot).toMatch(/flex:\s*none/u);
    expect(dot).toMatch(/box-sizing:\s*border-box/u);
    expect(dot).toMatch(/width:\s*var\(--mndw-space-2\)/u);
    expect(dot).toMatch(/height:\s*var\(--mndw-space-2\)/u);
    // The dot rests on the baseline with no offset of its own: it stands between the middle of the lowercase letters
    // and that of the capitals.
    expect(dot).not.toMatch(/inset|position|transform|margin-block|vertical-align/u);
    // The gray line before the color-mix line is what a browser without color-mix keeps.
    expect(dot).toMatch(
      /background:\s*var\(--mndw-text-subtle\);\s*background:\s*color-mix\(in srgb, var\(--mndw-text-subtle\) 60%, var\(--mndw-bg\)\);/u,
    );
    expect(plain).toMatch(/color:\s*var\(--mndw-text-muted\)/u);
    expect(plain).not.toMatch(/border|background|padding|border-radius|font|fill/u);
    expect(ruleBody(css, '.mndw-badge.mndw-badge--plain::before')).toMatch(/content:\s*none/u);
    expect(css).toMatch(/\.mndw-badge--warning::before \{[^}]*background:\s*var\(--mndw-warning\)/u);
    expect(css).toMatch(/\.mndw-badge\[title\][^{]*\{[^}]*text-decoration:\s*underline dotted/u);
    expect(css).toMatch(/\.mndw-badge\.mndw-badge--plain\[title\][^{]*\{[^}]*text-decoration:\s*underline dotted/u);
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.mndw-badge:not\(\.mndw-badge--plain\)::before/u);

    for (const tone of ['danger', 'success', 'warning', 'info']) {
      expect(ruleBody(css, `.mndw-badge--${tone}::before`)).toMatch(/background:\s*var\(--mndw-/u);
    }
  });
});

describe('neutral dot color', () => {
  it('is the one expression in kit.css and in the elements', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const base = await readFile(resolve(process.cwd(), 'src/styles/base.ts'), 'utf8');
    const expression = base.match(/neutralDotColor: CSSResult = css`([^`]+)`/u)?.[1];

    expect(expression).toBeDefined();
    expect(ruleBody(css, '.mndw-badge::before')).toContain(`background: ${expression};`);
  });
});

describe('mndw-subfields contract', () => {
  it('marks the group with an inline-start border, keeps no fill and resets what a fieldset adds', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const body = ruleBody(css, '.mndw-subfields');

    expect(body).toMatch(/border-inline-start:\s*calc\(2 \* var\(--mndw-border-w\)\) solid var\(--mndw-border\);/u);
    expect(body).not.toMatch(/background/u);
    expect(body).toMatch(/min-inline-size:\s*0;/u);
    expect(body).toMatch(/margin:\s*0;/u);
    expect(body.indexOf('border: 0;')).toBeGreaterThan(-1);
    expect(body.indexOf('border: 0;')).toBeLessThan(body.indexOf('border-inline-start'));
  });
});

describe('required marker contract', () => {
  it('draws the asterisk of <mndw-field required> in the danger color', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');

    expect(css.match(/\.mndw-field__required \{[^}]*\}/u)?.[0]).toMatch(/color:\s*var\(--mndw-danger\)/u);
  });
});
