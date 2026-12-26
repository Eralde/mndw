// @vitest-environment happy-dom
import {MNDW_TOKENS, type PaletteTokenMap} from '@mndw/sdk';
import {type MndwDropzone, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import PaletteImport from './PaletteImport.svelte';
import {appState} from '../../../state/app.svelte.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {MNDW_DERIVED_TOKENS} from '@mndw/sdk/tokens';

const valid = JSON.parse(JSON.stringify(MNDW_TOKENS)) as PaletteTokenMap;

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;
let onImportStart: ReturnType<typeof vi.fn<() => void>>;
let onPreview: ReturnType<typeof vi.fn<(palette: PaletteTokenMap, warnings: unknown[]) => void>>;
let onErrors: ReturnType<typeof vi.fn<(errors: string[]) => void>>;

function render(disabled = false): void {
  target = document.createElement('div');

  document.body.appendChild(target);

  onImportStart = vi.fn<() => void>();
  onPreview = vi.fn<(palette: PaletteTokenMap, warnings: unknown[]) => void>();
  onErrors = vi.fn<(errors: string[]) => void>();

  component = mount(
    PaletteImport,
    {
      target,
      props: {
        disabled,
        onImportStart,
        onPreview,
        onErrors,
      },
    },
  );

  flushSync();
}

function dropzone(): MndwDropzone {
  const found = target.querySelector<MndwDropzone>('mndw-dropzone');

  if (!found) {
    throw new Error('no dropzone rendered');
  }

  return found;
}

function zone(): HTMLElement {
  const found = dropzone().shadowRoot?.querySelector<HTMLElement>('[part="zone"]');

  if (!found) {
    throw new Error('no dropzone zone rendered');
  }

  return found;
}

async function fileInput(): Promise<HTMLInputElement> {
  await dropzone().updateComplete;

  const input = dropzone().shadowRoot?.querySelector<HTMLInputElement>('input[type="file"]');

  if (!input) {
    throw new Error('no file input rendered');
  }

  return input;
}

function paletteFile(contents: string): File {
  return new File([contents], 'mndw-palette.json', {type: 'application/json'});
}

async function chooseFile(contents: string): Promise<void> {
  const input = await fileInput();

  Object.defineProperty(input, 'files', {configurable: true, value: [paletteFile(contents)]});
  input.dispatchEvent(new Event('change', {bubbles: true}));
}

function dropFiles(files: File[]): DragEvent {
  const dataTransfer = new DataTransfer();

  for (const file of files) {
    dataTransfer.items.add(file);
  }

  const event = new DragEvent('drop', {bubbles: true, cancelable: true});

  Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
  dropzone().dispatchEvent(event);

  return event;
}

beforeAll(() => {
  defineMndwUi();
});

beforeEach(() => {
  appState.locale = 'en';
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }

  vi.restoreAllMocks();
  target?.remove();

  document.body.innerHTML = '';
});

describe('PaletteImport', () => {
  it('previews a valid palette file without reporting errors', async () => {
    render();
    await chooseFile(JSON.stringify(valid));

    await vi.waitFor(() => expect(onPreview).toHaveBeenCalledTimes(1));

    const [palette, warnings] = onPreview.mock.calls[0];

    expect(palette).toEqual(valid);
    expect(warnings).toEqual([]);
    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onErrors).not.toHaveBeenCalled();
  });

  it('reports invalid JSON and imports nothing', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render();
    await chooseFile('not json');

    await vi.waitFor(() => expect(onErrors).toHaveBeenCalledTimes(1));

    expect(onErrors).toHaveBeenCalledWith([hostT('settings.palette.invalid-json')]);
    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it('reports a palette with the wrong shape and imports nothing', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render();
    await chooseFile(JSON.stringify({dark: {bg: '#ffffff'}}));

    await vi.waitFor(() => expect(onErrors).toHaveBeenCalledTimes(1));

    expect(onErrors).toHaveBeenCalledWith([hostT('settings.palette.invalid-structure')]);
    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it('reports a bad hex color and imports nothing', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const invalid = JSON.parse(JSON.stringify(valid)) as PaletteTokenMap;

    invalid.dark.surface = '#12345';

    render();
    await chooseFile(JSON.stringify(invalid));

    await vi.waitFor(() => expect(onErrors).toHaveBeenCalledTimes(1));

    expect(onErrors).toHaveBeenCalledWith([hostT('settings.palette.invalid-structure')]);
    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });
});

describe('PaletteImport derived roles', () => {
  it('ignores legacy derived roles and logs a warning before previewing', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const oldPalette = JSON.parse(JSON.stringify(valid)) as Record<string, Record<string, unknown>>;

    oldPalette.dark.raisedFill = MNDW_DERIVED_TOKENS.dark.raisedButtonFill;

    render();
    await chooseFile(JSON.stringify(oldPalette));

    await vi.waitFor(() => expect(onPreview).toHaveBeenCalledTimes(1));

    const [palette] = onPreview.mock.calls[0];

    expect(palette.dark).not.toHaveProperty('raisedFill');
    expect(consoleWarn).toHaveBeenCalledWith(
      '[mndw] Ignored derived palette tokens from imported file.',
      ['Ignored derived palette token "dark.raisedFill".'],
    );
    expect(onErrors).not.toHaveBeenCalled();
  });
});

describe('PaletteImport dropzone', () => {
  it('renders the localized dropzone for JSON files', async () => {
    render();

    expect(dropzone().accept).toBe('.json,application/json');
    expect(dropzone().multiple).toBe(false);
    expect(dropzone().disabled).toBe(false);
    expect(dropzone().heading).toBe(hostT('settings.palette.drop-title'));
    expect(dropzone().hint).toBe(hostT('settings.palette.drop-hint'));
    expect(dropzone().browse).toBe(hostT('settings.palette.drop-browse'));

    await dropzone().updateComplete;

    expect(zone().getAttribute('aria-label')).toBe(
      `${hostT('settings.palette.drop-title')}. ${hostT('settings.palette.drop-hint')} ${
        hostT('settings.palette.drop-browse')
      }`,
    );
  });

  it('previews a palette dropped on the zone', async () => {
    render();
    dropFiles([paletteFile(JSON.stringify(valid))]);

    await vi.waitFor(() => expect(onPreview).toHaveBeenCalledTimes(1));

    expect(onPreview.mock.calls[0][0]).toEqual(valid);
    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onErrors).not.toHaveBeenCalled();
  });

  it('imports only the first of several dropped files', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render();
    dropFiles([paletteFile('not json'), paletteFile(JSON.stringify(valid))]);

    await vi.waitFor(() => expect(onErrors).toHaveBeenCalledTimes(1));

    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it('opens the file picker from Enter and Space', async () => {
    render();

    const click = vi.spyOn(await fileInput(), 'click');

    zone().dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
    zone().dispatchEvent(new KeyboardEvent('keydown', {key: ' ', bubbles: true, cancelable: true}));

    expect(click).toHaveBeenCalledTimes(2);
  });

  it('ignores a drop and leaves the tab order while disabled', async () => {
    render(true);
    await dropzone().updateComplete;

    const event = dropFiles([paletteFile(JSON.stringify(valid))]);

    expect(dropzone().disabled).toBe(true);
    expect(zone().getAttribute('tabindex')).toBe('-1');
    expect(event.defaultPrevented).toBe(true);
    expect(onImportStart).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
  });
});
