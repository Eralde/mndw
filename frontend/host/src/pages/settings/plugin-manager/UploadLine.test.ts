// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import {createTestLocaleController} from '../../../testing/test-locale.js';
import UploadLine from './UploadLine.svelte';
import {UploadView} from './upload-view.svelte.js';

const {context} = createTestLocaleController();

/** The line in both of its places, the way the page and the window "Add plugin" hold it, over one state. */
function mountBoth(view: UploadView, options: {anchor?: HTMLElement; onChoose?: () => void} = {}) {
  const page = document.createElement('div');
  const dialog = document.createElement('div');

  document.body.append(page, dialog);

  const pageLine = mount(
    UploadLine,
    {
      target: page,
      context,
      props: {view, place: 'page', onChoose: options.onChoose ?? (() => undefined), focusAnchor: () => options.anchor},
    },
  );
  const dialogLine = mount(
    UploadLine,
    {target: dialog, context, props: {view, place: 'dialog', focusAnchor: () => options.anchor}},
  );

  flushSync();

  return {page, dialog, stop: () => void Promise.all([unmount(pageLine), unmount(dialogLine)])};
}

function sending(view: UploadView, name = 'my-widget.zip'): void {
  view.fileName = name;
  view.fresh = true;
  view.status = 'uploading';
}

describe('UploadLine', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('draws the progress in the window while it is open and on the page otherwise, never in both', () => {
    const view = new UploadView();
    const {page, dialog, stop} = mountBoth(view);

    sending(view);
    flushSync();

    expect(page.querySelector('.mndw-upload__status')?.textContent).toContain('my-widget.zip');
    expect(dialog.querySelector('.mndw-upload__status')).toBeNull();

    view.moveTo(true);
    flushSync();

    expect(page.querySelector('.mndw-upload__status')).toBeNull();
    expect(dialog.querySelector('.mndw-upload__status')?.textContent).toContain('my-widget.zip');

    view.moveTo(false);
    flushSync();

    expect(page.querySelector('.mndw-upload__status')).not.toBeNull();
    expect(dialog.querySelector('.mndw-upload__status')).toBeNull();

    stop();
  });

  it('draws the refusal in the window while it is open and on the page otherwise, never in both', () => {
    const view = new UploadView();
    const {page, dialog, stop} = mountBoth(view);

    view.moveTo(true);

    view.fileName = 'notes.txt';

    view.refuse('Choose a ZIP file.');
    flushSync();

    expect(dialog.querySelector('.mndw-upload__error')?.textContent).toContain('notes.txt: Choose a ZIP file.');
    expect(page.querySelector('.mndw-upload__error')).toBeNull();

    view.moveTo(false);
    flushSync();

    expect(page.querySelector('.mndw-upload__error')?.textContent).toContain('notes.txt: Choose a ZIP file.');
    expect(dialog.querySelector('.mndw-upload__error')).toBeNull();

    stop();
  });

  it('has no button for another file in the window, where the file button stands beside the line', () => {
    const view = new UploadView();
    const {page, dialog, stop} = mountBoth(view);

    view.moveTo(true);
    view.refuse('Choose a ZIP file.');
    flushSync();

    expect(dialog.querySelectorAll('mndw-button')).toHaveLength(1);

    view.moveTo(false);
    flushSync();

    expect(page.querySelectorAll('mndw-button')).toHaveLength(2);

    stop();
  });

  it('tells a screen reader of the error where it first appeared, and not again when the line moves', () => {
    const view = new UploadView();
    const {page, dialog, stop} = mountBoth(view);

    view.moveTo(true);
    view.refuse('Choose a ZIP file.');
    flushSync();

    expect(dialog.querySelector('[role="alert"]')).not.toBeNull();

    view.moveTo(false);
    flushSync();

    expect(page.querySelector('.mndw-upload__error')).not.toBeNull();
    expect(page.querySelector('[role="alert"]')).toBeNull();

    view.moveTo(true);
    flushSync();

    expect(dialog.querySelector('.mndw-upload__error')).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')).toBeNull();

    stop();
  });

  it('tells a screen reader of the progress once, and not again when the line moves', () => {
    const view = new UploadView();
    const {page, dialog, stop} = mountBoth(view);

    view.moveTo(true);
    sending(view);
    flushSync();

    expect(dialog.querySelector('.mndw-upload__status')?.getAttribute('role')).toBe('status');

    view.moveTo(false);
    flushSync();

    expect(page.querySelector('.mndw-upload__status')).not.toBeNull();
    expect(page.querySelector('.mndw-upload__status')?.getAttribute('role')).toBeNull();

    stop();
  });

  it('tells a screen reader of an error that comes again, after the old one went', () => {
    const view = new UploadView();
    const {dialog, stop} = mountBoth(view);

    view.moveTo(true);
    view.refuse('Choose a ZIP file.');
    flushSync();

    const first = dialog.querySelector('[role="alert"]');

    view.error = '';

    flushSync();
    view.refuse('Choose a ZIP file.');
    flushSync();

    expect(dialog.querySelector('[role="alert"]')).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')).not.toBe(first);

    stop();
  });

  it('does not take focus when its error moves to the page after the window closed', async () => {
    const view = new UploadView();
    const anchor = document.createElement('button');

    document.body.appendChild(anchor);

    const {page, stop} = mountBoth(view, {anchor});

    view.moveTo(true);
    view.refuse('Choose a ZIP file.');
    flushSync();
    anchor.focus();
    view.moveTo(false);
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(page.querySelector('.mndw-upload__error')).not.toBeNull();
    expect(document.activeElement).toBe(anchor);

    stop();
  });

  it('gives focus to the file button when the error goes while its own close button holds focus', () => {
    const view = new UploadView();
    const anchor = document.createElement('button');

    document.body.appendChild(anchor);

    const {dialog, stop} = mountBoth(view, {anchor});

    view.moveTo(true);
    view.refuse('Choose a ZIP file.');
    flushSync();

    const close = dialog.querySelector('mndw-button') as HTMLElement;

    close.focus();
    expect(document.activeElement).toBe(close);

    view.error = '';

    flushSync();

    expect(dialog.querySelector('.mndw-upload__error')).toBeNull();
    expect(document.activeElement).toBe(anchor);

    stop();
  });

  it('brings the line of the window into view where it appears, and not when the window opens again', async () => {
    const view = new UploadView();
    const {dialog, stop} = mountBoth(view);
    const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => undefined);

    try {
      view.moveTo(true);
      view.refuse('Choose a ZIP file.');
      flushSync();

      expect(dialog.querySelector('.mndw-upload__error')).not.toBeNull();

      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

      expect(reveal).toHaveBeenCalledOnce();

      view.moveTo(false);
      flushSync();
      view.moveTo(true);
      flushSync();

      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

      expect(dialog.querySelector('.mndw-upload__error')).not.toBeNull();
      expect(reveal).toHaveBeenCalledOnce();
    } finally {
      reveal.mockRestore();
      stop();
    }
  });
});
