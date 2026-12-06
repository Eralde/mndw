// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {defineComponents, mount, press} from '../testing/index.js';
import {MNDW_DROPZONE_FILES_EVENT, MNDW_DROPZONE_TAG, MndwDropzone, type MndwDropzoneFilesDetail} from './dropzone.js';

defineComponents([MNDW_DROPZONE_TAG, MndwDropzone]);

function need<T extends Element>(node: T | null | undefined, what: string): T {
  if (!node) {
    throw new Error(`missing ${what}`);
  }

  return node;
}

function zone(element: MndwDropzone): HTMLElement {
  return need(element.shadowRoot?.querySelector<HTMLElement>('[part="zone"]'), 'zone');
}

function input(element: MndwDropzone): HTMLInputElement {
  return need(element.shadowRoot?.querySelector<HTMLInputElement>('input[type="file"]'), 'file input');
}

function listen(element: MndwDropzone): ReturnType<typeof vi.fn<(files: File[]) => void>> {
  const spy = vi.fn<(files: File[]) => void>();

  element.addEventListener(MNDW_DROPZONE_FILES_EVENT, (event) => {
    spy((event as CustomEvent<MndwDropzoneFilesDetail>).detail.files);
  });

  return spy;
}

function drop(target: EventTarget, files: File[]): DragEvent {
  const event = new DragEvent('drop', {bubbles: true, cancelable: true});
  const transfer = new DataTransfer();

  for (const file of files) {
    transfer.items.add(file);
  }

  Object.defineProperty(event, 'dataTransfer', {value: transfer});
  target.dispatchEvent(event);

  return event;
}

function pick(element: MndwDropzone, files: File[]): void {
  const field = input(element);

  Object.defineProperty(field, 'files', {configurable: true, value: files});
  Object.defineProperty(field, 'value', {configurable: true, writable: true, value: 'C:\\fakepath\\a.zip'});
  field.dispatchEvent(new Event('change', {bubbles: true}));
}

const A = new File(['a'], 'a.zip');
const B = new File(['b'], 'b.zip');

const MARKUP = '<mndw-dropzone heading="Upload" hint="Drop a file" browse="Browse"></mndw-dropzone>';

describe('<mndw-dropzone> rendering', () => {
  it('defaults to a single-file L zone and reflects its attributes', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);

    expect(element.size).toBe('l');
    expect(element.getAttribute('size')).toBe('l');
    expect(element.multiple).toBe(false);
    expect(element.disabled).toBe(false);
    expect(element.accept).toBe('');
    expect(MndwDropzone.styles.cssText).toContain(':host([size=\'xl\'])');
  });
});

describe('<mndw-dropzone> accessible name', () => {
  it('shows the caller texts and names the zone from every visible text, the browse label included', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const root = zone(element);

    expect(root.getAttribute('role')).toBe('button');
    expect(root.getAttribute('aria-label')).toBe('Upload. Drop a file Browse');
    expect(element.shadowRoot?.querySelector('[part="heading"]')?.textContent).toBe('Upload');
    expect(element.shadowRoot?.querySelector('[part="hint"]')?.textContent).toBe('Drop a file');
    expect(element.shadowRoot?.querySelector('[part="browse"]')?.textContent).toContain('Browse');
  });

  it('prefers an authored aria-label for the name', async () => {
    const element = await mount(
      '<mndw-dropzone aria-label="Upload plugin ZIP" heading="Upload"></mndw-dropzone>',
      MNDW_DROPZONE_TAG,
    );

    expect(zone(element).getAttribute('aria-label')).toBe('Upload plugin ZIP');
  });

  it('leaves empty texts out of the name', async () => {
    const element = await mount('<mndw-dropzone browse="Browse"></mndw-dropzone>', MNDW_DROPZONE_TAG);

    expect(zone(element).getAttribute('aria-label')).toBe('Browse');

    element.heading = 'Upload';
    await element.updateComplete;

    expect(zone(element).getAttribute('aria-label')).toBe('Upload. Browse');
  });
});

describe('<mndw-dropzone> rendering details', () => {
  it('hides an empty heading and hint', async () => {
    const element = await mount('<mndw-dropzone hint="Drop"></mndw-dropzone>', MNDW_DROPZONE_TAG);

    expect(element.shadowRoot?.querySelector<HTMLElement>('[part="heading"]')?.hidden).toBe(true);
    expect(element.shadowRoot?.querySelector<HTMLElement>('[part="hint"]')?.hidden).toBe(false);
  });

  it('passes accept and multiple to the file input and sizes the browse button by size', async () => {
    const element = await mount(
      '<mndw-dropzone accept=".zip" multiple size="xl" browse="Browse"></mndw-dropzone>',
      MNDW_DROPZONE_TAG,
    );
    const browse = need(element.shadowRoot?.querySelector('[part="browse"]'), 'browse');

    expect(input(element).accept).toBe('.zip');
    expect(input(element).multiple).toBe(true);
    expect(browse.getAttribute('size')).toBe('md');

    element.size = 'l';
    await element.updateComplete;

    expect(browse.getAttribute('size')).toBe('sm');
  });

  it('keeps the visible browse button out of the tab order and the accessibility tree', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const browse = need(element.shadowRoot?.querySelector('[part="browse"]'), 'browse');

    expect(browse.hasAttribute('inert')).toBe(true);
    expect(browse.getAttribute('aria-hidden')).toBe('true');
    expect(zone(element).getAttribute('tabindex')).toBe('0');
  });
});

describe('<mndw-dropzone> drop', () => {
  it('emits the files in a non-bubbling event', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const events: Event[] = [];

    element.addEventListener(MNDW_DROPZONE_FILES_EVENT, (event) => events.push(event));
    drop(element, [A]);

    expect(events).toHaveLength(1);
    expect(events[0]?.bubbles).toBe(false);
  });

  it('emits the dropped files and prevents the browser default', async () => {
    const element = await mount('<mndw-dropzone multiple></mndw-dropzone>', MNDW_DROPZONE_TAG);
    const spy = listen(element);
    const event = drop(element, [A, B]);

    expect(event.defaultPrevented).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith([A, B]);
  });

  it('keeps only the first file when multiple is not set', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const spy = listen(element);

    drop(element, [A, B]);

    expect(spy).toHaveBeenCalledWith([A]);
  });

  it('emits nothing for a drop without files', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const spy = listen(element);

    drop(element, []);

    expect(spy).not.toHaveBeenCalled();
  });
});

describe('<mndw-dropzone> drag highlight', () => {
  it('prevents the default on dragover and highlights until dragleave or drop', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const over = new DragEvent('dragover', {bubbles: true, cancelable: true});

    element.dispatchEvent(over);
    await element.updateComplete;

    expect(over.defaultPrevented).toBe(true);
    expect(zone(element).classList.contains('drag-over')).toBe(true);

    element.dispatchEvent(new DragEvent('dragleave', {bubbles: true}));
    await element.updateComplete;

    expect(zone(element).classList.contains('drag-over')).toBe(false);

    element.dispatchEvent(new DragEvent('dragover', {bubbles: true, cancelable: true}));
    drop(element, [A]);
    await element.updateComplete;

    expect(zone(element).classList.contains('drag-over')).toBe(false);
  });

  it('keeps the highlight when the pointer moves onto an inner element', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);

    element.dispatchEvent(new DragEvent('dragover', {bubbles: true, cancelable: true}));

    const leave = new DragEvent('dragleave', {bubbles: true});

    // happy-dom's DragEvent drops `relatedTarget` from its init.
    Object.defineProperty(leave, 'relatedTarget', {value: zone(element)});
    element.dispatchEvent(leave);
    await element.updateComplete;

    expect(zone(element).classList.contains('drag-over')).toBe(true);
  });
});

describe('<mndw-dropzone> picker', () => {
  it('emits the picked files and resets the input', async () => {
    const element = await mount('<mndw-dropzone multiple></mndw-dropzone>', MNDW_DROPZONE_TAG);
    const spy = listen(element);

    pick(element, [A, B]);

    expect(spy).toHaveBeenCalledWith([A, B]);
    expect(input(element).value).toBe('');
  });

  it('keeps only the first picked file when multiple is not set', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const spy = listen(element);

    pick(element, [A, B]);

    expect(spy).toHaveBeenCalledWith([A]);
  });

  it('emits nothing when the picker is cancelled with no file', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const spy = listen(element);

    pick(element, []);

    expect(spy).not.toHaveBeenCalled();
  });

  it('opens the picker on a click on the zone, once', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const click = vi.spyOn(input(element), 'click');

    zone(element).click();

    expect(click).toHaveBeenCalledTimes(1);
  });

  it('does not reopen the picker for the click the file input itself raises', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const click = vi.spyOn(input(element), 'click');

    input(element).dispatchEvent(new MouseEvent('click', {bubbles: true, composed: true}));

    expect(click).not.toHaveBeenCalled();
  });
});

describe('<mndw-dropzone> keyboard', () => {
  it.each(['Enter', ' '])('opens the picker on %j and prevents the default', async (key) => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const click = vi.spyOn(input(element), 'click');
    const event = await press(element, key, zone(element));

    expect(click).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('ignores other keys', async () => {
    const element = await mount(MARKUP, MNDW_DROPZONE_TAG);
    const click = vi.spyOn(input(element), 'click');
    const event = await press(element, 'a', zone(element));

    expect(click).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('<mndw-dropzone> disabled', () => {
  it('leaves the tab order, says so to assistive technology and disables the controls', async () => {
    const element = await mount(`${MARKUP.replace('<mndw-dropzone', '<mndw-dropzone disabled')}`, MNDW_DROPZONE_TAG);
    const browse = need(element.shadowRoot?.querySelector('[part="browse"]'), 'browse');

    expect(zone(element).getAttribute('tabindex')).toBe('-1');
    expect(zone(element).getAttribute('aria-disabled')).toBe('true');
    expect(zone(element).classList.contains('disabled')).toBe(true);
    expect(input(element).disabled).toBe(true);
    expect(browse.hasAttribute('disabled')).toBe(true);
  });

  it('ignores a drop but still stops the browser from opening the file', async () => {
    const element = await mount('<mndw-dropzone disabled multiple></mndw-dropzone>', MNDW_DROPZONE_TAG);
    const spy = listen(element);
    const event = drop(element, [A]);

    expect(event.defaultPrevented).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not highlight on dragover', async () => {
    const element = await mount('<mndw-dropzone disabled></mndw-dropzone>', MNDW_DROPZONE_TAG);
    const over = new DragEvent('dragover', {bubbles: true, cancelable: true});
    const transfer = new DataTransfer();

    transfer.dropEffect = 'copy';
    Object.defineProperty(over, 'dataTransfer', {value: transfer});
    element.dispatchEvent(over);
    await element.updateComplete;

    expect(over.defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('none');
    expect(zone(element).classList.contains('drag-over')).toBe(false);
  });

  it('does not open the picker from a click or a key', async () => {
    const element = await mount('<mndw-dropzone disabled></mndw-dropzone>', MNDW_DROPZONE_TAG);
    const click = vi.spyOn(input(element), 'click');

    zone(element).click();
    await press(element, 'Enter', zone(element));
    await press(element, ' ', zone(element));

    expect(click).not.toHaveBeenCalled();
  });

  it('becomes active again when disabled is removed', async () => {
    const element = await mount('<mndw-dropzone disabled></mndw-dropzone>', MNDW_DROPZONE_TAG);

    element.disabled = false;
    await element.updateComplete;

    expect(zone(element).getAttribute('tabindex')).toBe('0');
    expect(zone(element).hasAttribute('aria-disabled')).toBe(false);
  });
});
