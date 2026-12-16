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
const KNOWN_ELEMENT_TAGS = ['mndw-field', 'mndw-progress', 'mndw-table'] as const;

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
    markup: 'inline status badge with --danger|--success|--warning|--info modifiers; no injected role',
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
    selector: '.mndw-status-dot',
    markup: 'decorative status dot with aria-hidden and --danger|--success|--warning|--info modifiers',
  },
  {
    selector: '.mndw-status-dot--danger',
    markup: 'danger status-dot modifier',
  },
  {
    selector: '.mndw-status-dot--success',
    markup: 'success status-dot modifier',
  },
  {
    selector: '.mndw-status-dot--warning',
    markup: 'warning status-dot modifier',
  },
  {
    selector: '.mndw-status-dot--info',
    markup: 'info status-dot modifier',
  },
  {
    selector: '.mndw-spinner',
    markup: 'decorative spinner with aria-hidden; consumer-owned busy semantics',
  },
  {
    selector: '.mndw-empty',
    markup: 'empty-state container with consumer-owned heading/status semantics',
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
    selector: '.mndw-field__hint',
    markup: 'internal: hint <mndw-field> creates',
  },
  {
    selector: '.mndw-field__error',
    markup: 'internal: error <mndw-field> creates with role=alert and control aria wiring',
  },
  {
    selector: '.mndw-card',
    markup: 'semantic article/section/div card container with no injected role',
  },
  {
    selector: '.mndw-link',
    markup: 'native <a> text link with hover and :focus-visible states; consumer-owned href and navigation',
  },
  {
    selector: '.mndw-toolbar',
    markup: 'semantic toolbar container with consumer-owned role/name',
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

  it('resets toolbar heading margins', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');

    expect(css).toMatch(
      /\.mndw-toolbar\s*>\s*:is\(\s*h1,\s*h2,\s*h3,\s*h4,\s*h5,\s*h6\s*\)\s*\{\s*margin:\s*0\s*;\s*\}/u,
    );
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

  it('uses a dedicated loop period and reduced-motion handling for the spinner', async () => {
    const css = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');

    const spinner = css.match(/\.mndw-spinner\s*\{([^}]*)\}/u)?.[1] ?? '';

    expect(spinner).toContain('--mndw-spinner-period');
    expect(spinner).toMatch(/animation:\s*mndw-spin\s+var\(--mndw-spinner-period,\s*900ms\)\s+linear\s+infinite/u);
    expect(spinner).not.toMatch(/animation:[^;]*var\(--mndw-duration-/u);
    expect(css).not.toContain('.mndw-progress');

    const reducedMotion = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/u)?.[1] ?? '';

    expect(reducedMotion).toContain('.mndw-spinner');
    expect(reducedMotion).toMatch(/animation-duration:\s*2\.4s/u);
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
