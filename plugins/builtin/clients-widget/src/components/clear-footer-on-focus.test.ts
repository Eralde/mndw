// @vitest-environment happy-dom
import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clearFooterOnFocus} from './clear-footer-on-focus';

function rect(top: number, bottom: number): DOMRect {
  return {top, bottom, left: 0, right: 100, width: 100, height: bottom - top} as DOMRect;
}

describe('clearFooterOnFocus', () => {
  let scroller: HTMLElement;
  let host: HTMLElement;
  let field: HTMLElement;
  let footer: HTMLElement;
  let footerButton: HTMLElement;
  let scrollBy: ReturnType<typeof vi.fn>;
  let stop: () => void;

  beforeEach(() => {
    scroller = document.createElement('div');
    host = document.createElement('div');
    field = document.createElement('div');
    footer = document.createElement('div');
    footerButton = document.createElement('button');
    scrollBy = vi.fn();

    scroller.style.overflowY = 'auto';
    scroller.scrollBy = scrollBy as unknown as typeof scroller.scrollBy;

    footer.append(footerButton);
    host.append(field, footer);
    scroller.append(host);
    document.body.append(scroller);

    vi.spyOn(footer, 'getBoundingClientRect').mockReturnValue(rect(700, 780));
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => callback(0));

    stop = clearFooterOnFocus(host, footer);
  });

  afterEach(() => {
    stop();
    scroller.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('scrolls a field that takes the focus under the footer clear of it', () => {
    vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(rect(660, 740));
    field.dispatchEvent(new FocusEvent('focusin', {bubbles: true}));

    expect(scrollBy).toHaveBeenCalledExactlyOnceWith({top: 48});
  });

  it('leaves a field alone that is clear of the footer, and the buttons of the footer itself', () => {
    vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(rect(300, 340));
    vi.spyOn(footerButton, 'getBoundingClientRect').mockReturnValue(rect(730, 770));
    field.dispatchEvent(new FocusEvent('focusin', {bubbles: true}));
    footerButton.dispatchEvent(new FocusEvent('focusin', {bubbles: true}));

    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('stops listening when it is cleaned up', () => {
    vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(rect(660, 740));
    stop();
    field.dispatchEvent(new FocusEvent('focusin', {bubbles: true}));

    expect(scrollBy).not.toHaveBeenCalled();
  });
});

describe('the copy in the MWS page', () => {
  const drawerCopy = resolve(process.cwd(), '../mws-page/src/components/client-drawer/clear-footer-on-focus.ts');

  it.skipIf(!existsSync(drawerCopy))('is this file', () => {
    expect(readFileSync(drawerCopy, 'utf8')).toBe(
      readFileSync(resolve(process.cwd(), 'src/components/clear-footer-on-focus.ts'), 'utf8'),
    );
  });
});
