import {describe, expect, it} from 'vitest';
import {type IconNameCheck, iconMaskImage, iconNameFromFile} from './menu-icon-library.js';

const file = (name: string, type = ''): Pick<File, 'name' | 'type'> => ({name, type});

describe('iconNameFromFile', () => {
  it.each<[string, string, IconNameCheck]>([
    ['router.svg', '', {ok: true, name: 'router'}],
    ['Router.SVG', '', {ok: true, name: 'Router'}],
    ['an svg without the extension', 'image/svg+xml', {ok: true, name: 'an svg without the extension'}],
    ['  spaced  .svg', '', {ok: true, name: 'spaced'}],
    ['tab\there\u0085.svg', '', {ok: true, name: 'tabhere'}],
    ['zwj\u200dkept.svg', '', {ok: true, name: 'zwj\u200dkept'}],
    [`${'n'.repeat(64)}.svg`, '', {ok: true, name: 'n'.repeat(64)}],
    ['router.png', 'image/png', {ok: false, problem: 'not-svg-file'}],
    ['router', '', {ok: false, problem: 'not-svg-file'}],
    [`${'n'.repeat(65)}.svg`, '', {ok: false, problem: 'name-too-long'}],
    ['.svg', '', {ok: false, problem: 'name-invalid'}],
    ['\u200d\u0301 .svg', '', {ok: false, problem: 'name-invalid'}],
    ['rtl\u202eicon.svg', '', {ok: false, problem: 'name-invalid'}],
    ['iso\u2066late.svg', '', {ok: false, problem: 'name-invalid'}],
    ['line\u2028break.svg', '', {ok: false, problem: 'name-invalid'}],
    ['broken\ufffd.svg', '', {ok: false, problem: 'name-invalid'}],
    ['lone\ud800.svg', '', {ok: false, problem: 'name-invalid'}],
  ])('%j (%s) gives %j, as the device rule says', (name, type, expected) => {
    expect(iconNameFromFile(file(name, type))).toEqual(expected);
  });
});

describe('iconMaskImage', () => {
  it('is a base64 data URL of the UTF-8 bytes', () => {
    const svg = '<svg viewBox="0 0 1 1"><title>é</title></svg>';
    const mask = iconMaskImage(svg);
    const encoded = /^url\("data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"\)$/u.exec(mask)?.[1] ?? '';
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));

    expect(new TextDecoder().decode(bytes)).toBe(svg);
  });
});
