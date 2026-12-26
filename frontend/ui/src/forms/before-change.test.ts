// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {MndwBeforeChangeEvent, dispatchBeforeChange} from './before-change.js';

describe('mndwbeforechange', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is a cancelable, non-bubbling plain Event that carries the next value', () => {
    const event = new MndwBeforeChangeEvent(true);

    expect(event.type).toBe('mndwbeforechange');
    expect(event.checked).toBe(true);
    expect(event.cancelable).toBe(true);
    expect(event.bubbles).toBe(false);
    expect(event.composed).toBe(false);
    expect(event instanceof CustomEvent).toBe(false);
  });

  it('reports whether the change may go ahead', () => {
    const host = document.createElement('div');

    expect(dispatchBeforeChange(host, true)).toBe(true);

    host.addEventListener('mndwbeforechange', (event) => event.preventDefault());

    expect(dispatchBeforeChange(host, true)).toBe(false);
  });

  it('does not log for a synchronous preventDefault', () => {
    const host = document.createElement('div');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    host.addEventListener('mndwbeforechange', (event) => event.preventDefault());
    dispatchBeforeChange(host, true);

    expect(error).not.toHaveBeenCalled();
  });

  it('logs the element and the fix for a preventDefault after dispatch, for example after an await', async () => {
    const host = document.createElement('mndw-switch');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    host.addEventListener(
      'mndwbeforechange',
      (event) => {
        void Promise.resolve().then(() => event.preventDefault());
      },
    );

    expect(dispatchBeforeChange(host, true)).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('<mndw-switch>');
    expect(String(error.mock.calls[0]?.[0])).toContain('synchronously');
  });

  it('names the element for a late preventDefault even when it sits inside a shadow root', () => {
    const outer = document.createElement('div');
    const root = outer.attachShadow({mode: 'open'});
    const host = document.createElement('mndw-switch');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let captured: Event | undefined;

    root.append(host);
    host.addEventListener(
      'mndwbeforechange',
      (event) => {
        captured = event;
      },
    );
    dispatchBeforeChange(host, true);
    captured?.preventDefault();

    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('<mndw-switch>');
  });
});
