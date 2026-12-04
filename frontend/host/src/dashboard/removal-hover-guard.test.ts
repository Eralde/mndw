// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {REMOVAL_HOVER_GUARD_CLASS, createRemovalHoverGuard} from './removal-hover-guard.js';

function pointer(type: 'pointerdown' | 'pointermove', clientX: number, clientY: number, pointerType = 'mouse'): void {
  window.dispatchEvent(new PointerEvent(type, {clientX, clientY, pointerType}));
}

describe('createRemovalHoverGuard', () => {
  let root: HTMLElement;
  let guard: ReturnType<typeof createRemovalHoverGuard>;

  beforeEach(() => {
    root = document.createElement('div');
    guard = createRemovalHoverGuard(root);
  });

  afterEach(() => {
    guard.dispose();
    vi.restoreAllMocks();
  });

  it('keeps the guard on while the pointer rests where the removal happened', () => {
    pointer('pointerdown', 100, 40);
    guard.arm();

    expect(root.classList.contains(REMOVAL_HOVER_GUARD_CLASS)).toBe(true);

    // A reflow makes the browser repeat the last position without real movement.
    pointer('pointermove', 100, 40);
    pointer('pointermove', 102, 41);

    expect(root.classList.contains(REMOVAL_HOVER_GUARD_CLASS)).toBe(true);
  });

  it('releases the guard once the pointer really moves', () => {
    pointer('pointerdown', 100, 40);
    guard.arm();
    pointer('pointermove', 130, 40);

    expect(root.classList.contains(REMOVAL_HOVER_GUARD_CLASS)).toBe(false);
  });

  it('releases the guard on a key press so keyboard users are never blocked', () => {
    pointer('pointerdown', 100, 40);
    guard.arm();
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Tab'}));

    expect(root.classList.contains(REMOVAL_HOVER_GUARD_CLASS)).toBe(false);
  });

  it('does not arm after a touch, which has no resting pointer', () => {
    pointer('pointerdown', 100, 40, 'touch');
    guard.arm();

    expect(root.classList.contains(REMOVAL_HOVER_GUARD_CLASS)).toBe(false);
  });
});

describe('createRemovalHoverGuard dispose', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clears the class on dispose and ignores a later arm', () => {
    const root = document.createElement('div');
    const guard = createRemovalHoverGuard(root);

    pointer('pointerdown', 100, 40);
    guard.arm();
    guard.dispose();

    expect(root.classList.contains(REMOVAL_HOVER_GUARD_CLASS)).toBe(false);

    guard.arm();
    expect(root.classList.contains(REMOVAL_HOVER_GUARD_CLASS)).toBe(false);
  });

  it('removes every window listener it added on dispose', () => {
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    const scoped = createRemovalHoverGuard(document.createElement('div'));

    const registrations = added.mock.calls.filter(([type]) => ['pointerdown', 'pointermove', 'keydown'].includes(type));

    expect(registrations.map(([type]) => type).sort()).toEqual(['keydown', 'pointerdown', 'pointermove']);

    scoped.dispose();

    for (const [type, listener, options] of registrations) {
      expect(removed).toHaveBeenCalledWith(type, listener, options);
    }
  });
});
