// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {installUnloadPrompt} from './unload.js';

describe('installUnloadPrompt', () => {
  it('cancels beforeunload and sets an empty return value when unload is blocked', () => {
    const mayUnload = vi.fn(() => false);
    const remove = installUnloadPrompt(window, mayUnload);
    const event = new Event('beforeunload', {cancelable: true}) as BeforeUnloadEvent;

    window.dispatchEvent(event);

    expect(mayUnload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(event.returnValue).toBe('');

    remove();
  });

  it('leaves beforeunload uncanceled when unload is allowed', () => {
    const mayUnload = vi.fn(() => true);
    const remove = installUnloadPrompt(window, mayUnload);
    const event = new Event('beforeunload', {cancelable: true}) as BeforeUnloadEvent;

    window.dispatchEvent(event);

    expect(mayUnload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);

    remove();
  });

  it('stops handling beforeunload after removal', () => {
    const mayUnload = vi.fn(() => false);
    const remove = installUnloadPrompt(window, mayUnload);

    remove();
    window.dispatchEvent(new Event('beforeunload', {cancelable: true}));

    expect(mayUnload).not.toHaveBeenCalled();
  });
});
