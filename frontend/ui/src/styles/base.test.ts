// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {controlBase, controlSize} from './base.js';

describe('control size', () => {
  it('keeps md metrics on every control host so a nested md control resets sm inheritance', () => {
    const cssText = controlSize.cssText;
    const hostRule = /:host\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';
    const smRule = /:host\(\[size='sm'\]\)\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';

    // happy-dom does not resolve custom properties from shadow styles, so assert the cascade
    // contract instead: md defaults and sm overrides both live on :host, so the nearest control wins.
    expect(hostRule).toContain('--_mndw-control-h: var(--mndw-control-h)');
    expect(hostRule).toContain('--_mndw-control-padding: var(--mndw-space-3)');
    expect(smRule).toContain('--_mndw-control-h: var(--mndw-control-h-sm)');
    expect(smRule).toContain('--_mndw-control-padding: var(--mndw-space-2)');
    expect(cssText).not.toContain('--mndw-control-h:');
    expect(controlBase.cssText).toContain('min-height: var(--_mndw-control-h, var(--mndw-control-h))');
  });
});
