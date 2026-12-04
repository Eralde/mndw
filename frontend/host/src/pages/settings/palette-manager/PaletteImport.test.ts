// @vitest-environment happy-dom
import {MNDW_TOKENS, type PaletteTokenMap} from '@mndw/sdk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import PaletteImport from './PaletteImport.svelte';
import {appState} from '../../../state/app.svelte.js';
import {hostT} from '../../../services/host-i18n.svelte.js';

const valid = JSON.parse(JSON.stringify(MNDW_TOKENS)) as PaletteTokenMap;

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;
let onImportStart: ReturnType<typeof vi.fn<() => void>>;
let onPreview: ReturnType<typeof vi.fn<(palette: PaletteTokenMap, warnings: unknown[]) => void>>;
let onErrors: ReturnType<typeof vi.fn<(errors: string[]) => void>>;

function render(): void {
  target = document.createElement('div');
  document.body.appendChild(target);

  onImportStart = vi.fn<() => void>();
  onPreview = vi.fn<(palette: PaletteTokenMap, warnings: unknown[]) => void>();
  onErrors = vi.fn<(errors: string[]) => void>();

  component = mount(PaletteImport, {
    target,
    props: {
      disabled: false,
      onImportStart,
      onPreview,
      onErrors,
    },
  });
  flushSync();
}

function chooseFile(contents: string): void {
  const input = target.querySelector<HTMLInputElement>('input[type="file"]');

  if (!input) {
    throw new Error('no file input rendered');
  }

  const file = new File([contents], 'mndw-palette.json', {type: 'application/json'});

  Object.defineProperty(input, 'files', {configurable: true, value: [file]});
  input.dispatchEvent(new Event('change', {bubbles: true}));
}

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
    chooseFile(JSON.stringify(valid));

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
    chooseFile('not json');

    await vi.waitFor(() => expect(onErrors).toHaveBeenCalledTimes(1));

    expect(onErrors).toHaveBeenCalledWith([hostT('settings.palette.invalid-json')]);
    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it('reports a palette with the wrong shape and imports nothing', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render();
    chooseFile(JSON.stringify({dark: {bg: '#ffffff'}}));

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
    chooseFile(JSON.stringify(invalid));

    await vi.waitFor(() => expect(onErrors).toHaveBeenCalledTimes(1));

    expect(onErrors).toHaveBeenCalledWith([hostT('settings.palette.invalid-structure')]);
    expect(onImportStart).toHaveBeenCalledTimes(1);
    expect(onPreview).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });
});
