// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {TestResizeObserver} from './test-resize-observer.js';
import {watchTruncation} from './truncation.js';

let element: HTMLElement;
let scrollWidth = 100;
let disconnectSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  scrollWidth = 100;

  TestResizeObserver.reset();
  vi.stubGlobal('ResizeObserver', TestResizeObserver);

  disconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect');
  element = document.createElement('span');
  element.textContent = 'text';

  Object.defineProperty(element, 'scrollWidth', {get: () => scrollWidth});
  Object.defineProperty(element, 'clientWidth', {get: () => 100});
  document.body.appendChild(element);
});

afterEach(() => {
  element.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function attach(onChange: (truncated: boolean) => void): () => void {
  const cleanup = watchTruncation(onChange)(element);

  if (typeof cleanup !== 'function') {
    throw new Error('the attachment returned no cleanup');
  }

  return cleanup;
}

describe('watchTruncation', () => {
  it('reports the state on mount and again after a resize', () => {
    const onChange = vi.fn();

    attach(onChange);
    expect(onChange).toHaveBeenLastCalledWith(false);

    scrollWidth = 200;

    TestResizeObserver.instances[0]?.resize(100);
    expect(onChange).toHaveBeenLastCalledWith(true);
  });

  it('reports again after the text changes', async () => {
    const onChange = vi.fn();

    attach(onChange);

    scrollWidth = 200;
    element.textContent = 'a longer text';

    await Promise.resolve();

    expect(onChange).toHaveBeenLastCalledWith(true);
  });

  it('stops observing size and text after teardown', async () => {
    const onChange = vi.fn();
    const cleanup = attach(onChange);

    cleanup();
    onChange.mockClear();

    expect(disconnectSpy).toHaveBeenCalledOnce();
    // The test observer refuses a resize once it is disconnected.
    expect(() => TestResizeObserver.instances[0]?.resize(50)).toThrow();

    scrollWidth = 200;
    element.textContent = 'changed after teardown';

    await Promise.resolve();

    expect(onChange).not.toHaveBeenCalled();
  });
});
