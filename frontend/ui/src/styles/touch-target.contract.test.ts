// @vitest-environment happy-dom
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {MndwAccordionItem} from '../accordion/accordion-item.js';
import {MndwButton} from '../button/button.js';
import {MndwCheckbox} from '../checkbox/checkbox.js';
import {MndwRadio} from '../radio/radio.js';
import {MndwSegmented} from '../segmented/segmented.js';
import {MndwSlider} from '../slider/slider.js';
import {MndwSwitch} from '../switch/switch.js';
import {touchTarget} from './base.js';

const ruleBody = (cssText: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

  return cssText.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'u'))?.[1] ?? '';
};

const normalize = (value: string): string => value.replace(/\s+/gu, '');

describe('shared tap-area rule', () => {
  it.each(['before', 'after'] as const)('builds a centered %s hit area from the target token', (pseudo) => {
    const cssText = touchTarget('.target', pseudo).cssText;

    expect(ruleBody(cssText, '.target')).toContain('position: relative;');
    expect(ruleBody(cssText, '.target')).toContain('isolation: isolate;');
    expect(ruleBody(cssText, `.target::${pseudo}`)).toContain('width: max(var(--mndw-target-min), 100%);');
    expect(ruleBody(cssText, `.target::${pseudo}`)).toContain('height: max(var(--mndw-target-min), 100%);');
    expect(ruleBody(cssText, `.target::${pseudo}`)).toContain('top: 50%;');
    expect(ruleBody(cssText, `.target::${pseudo}`)).toContain('left: 50%;');
    expect(ruleBody(cssText, `.target::${pseudo}`)).toContain('transform: translate(-50%, -50%);');
    expect(ruleBody(cssText, `.target::${pseudo}`)).toContain('pointer-events: auto;');
    expect(ruleBody(cssText, `.target::${pseudo}`)).toContain('z-index: 0;');
  });

  it('keeps the plugin-author class rule equal to the shadow-root helper', async () => {
    const kitCss = await readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');
    const helperCss = touchTarget('.mndw-touch-target', 'after').cssText;

    expect(normalize(ruleBody(kitCss, '.mndw-touch-target'))).toBe(
      normalize(ruleBody(helperCss, '.mndw-touch-target')),
    );
    expect(normalize(ruleBody(kitCss, '.mndw-touch-target::after'))).toBe(
      normalize(ruleBody(helperCss, '.mndw-touch-target::after')),
    );
  });
});

describe('touch sizing contracts', () => {
  it('gives buttons a minimum width and an invisible expansion for sm height', () => {
    const cssText = MndwButton.styles.cssText;

    expect(cssText).toContain('min-width: var(--mndw-target-min);');
    expect(cssText).toContain('button::after');
    expect(cssText).toContain('min-height: var(--_mndw-control-h, var(--mndw-control-h));');
  });

  it('keeps group padding outside the segment target minimum', () => {
    const cssText = MndwSegmented.styles.cssText;
    const normalizedCssText = cssText.replace(/\s+/gu, '');

    expect(cssText).toContain('padding: 0.125rem;');
    expect(normalizedCssText).toContain(
      '--_mndw-control-height:max(calc(var(--_mndw-control-h)-2*var(--mndw-border-w)-2*0.125rem),var(--mndw-target-min))',
    );
  });

  it('grows checkbox and radio rows to the target size instead of overlaying neighboring rows', () => {
    expect(MndwCheckbox.styles.cssText).toContain('min-height: var(--mndw-target-min);');
    expect(MndwRadio.styles.cssText).toContain('min-height: var(--mndw-target-min);');
  });

  it('expands switch, slider-thumb, and accordion-chevron hit areas with the shared helper', () => {
    expect(MndwSwitch.styles.cssText).toContain(':host::after');
    expect(MndwSlider.styles.cssText).toContain('[part=\'thumb\']::after');
    expect(MndwAccordionItem.styles.cssText).toContain('.chevron::after');
  });

  it('sizes the accordion chevron from the target token and keeps the header gap', () => {
    const cssText = MndwAccordionItem.styles.cssText;
    const chevron = cssText.match(/(?:^|\})\s*\.chevron\s*\{([^}]*)\}/u)?.[1] ?? '';

    expect(cssText).toContain('gap: var(--mndw-space-2);');
    expect(chevron).toContain('box-sizing: border-box;');
    expect(chevron).toMatch(/width:\s*max\([^;]*var\(--mndw-target-min\)/u);
    expect(chevron).toMatch(/height:\s*max\([^;]*var\(--mndw-target-min\)/u);
    expect(chevron).toMatch(/font-size:\s*max\([^;]*var\(--mndw-target-min\)/u);
  });
});
