import {describe, expect, it} from 'vitest';
import {assertTileActions, classifyTileSize} from './tile.js';

const action = {id: 'settings', icon: 'settings', label: 'Settings', onClick: (): void => {}};

describe('assertTileActions', () => {
  it.each([
    ['non-array input', null],
    ['empty id', [{...action, id: ''}]],
    ['duplicate id', [action, {...action}]],
    ['empty label', [{...action, label: ''}]],
    ['missing onClick', [{id: action.id, icon: action.icon, label: action.label}]],
  ])('rejects %s', (_name, actions) => {
    expect(() => assertTileActions(actions)).toThrow(TypeError);
  });

  it('accepts a valid set, including a text-only action', () => {
    expect(() => assertTileActions([action, {id: 'text', label: 'Text', onClick: (): void => {}}])).not.toThrow();
  });

  it.each([
    ['a non-boolean showLabel', {...action, showLabel: 'yes'}, /showLabel must be a boolean/u],
    ['a non-boolean danger', {...action, danger: 1}, /danger must be a boolean/u],
    [
      'a hidden label without an icon',
      {id: 'x', label: 'X', showLabel: false, onClick: (): void => {}},
      /needs an icon or a visible label/u,
    ],
    ['danger with pressed', {...action, danger: true, pressed: false}, /can't be both danger and a toggle/u],
  ])('rejects %s', (_name, candidate, message) => {
    expect(() => assertTileActions([candidate])).toThrow(message);
  });

  it('uses the tile API name in its default errors', () => {
    expect(() => assertTileActions(null)).toThrow('tile.setActions() requires an array.');
  });

  it('uses a supplied page API name in its errors', () => {
    expect(() => assertTileActions(null, 'page.setActions()')).toThrow('page.setActions() requires an array.');
  });
});

describe('classifyTileSize', () => {
  // The cut-offs are rem lengths, so they move with the root font size.
  it.each(
    [
      [16, 359.5, 'narrow'],
      [16, 360, 'medium'],
      [16, 599.5, 'medium'],
      [16, 600, 'wide'],
      [20, 449.5, 'narrow'],
      [20, 450, 'medium'],
      [20, 749.5, 'medium'],
      [20, 750, 'wide'],
    ] as const,
  )('classifies width at root %ipx, %f px as %s', (rootFontPx, width, widthClass) => {
    expect(classifyTileSize({width, height: 300}, rootFontPx).widthClass).toBe(widthClass);
  });

  it.each(
    [
      [16, 199.5, 'short'],
      [16, 200, 'medium'],
      [16, 399.5, 'medium'],
      [16, 400, 'tall'],
      [20, 249.5, 'short'],
      [20, 250, 'medium'],
      [20, 499.5, 'medium'],
      [20, 500, 'tall'],
    ] as const,
  )('classifies height at root %ipx, %f px as %s', (rootFontPx, height, heightClass) => {
    expect(classifyTileSize({width: 480, height}, rootFontPx).heightClass).toBe(heightClass);
  });

  it('gives auto for a null height, as in the mobile layout', () => {
    expect(classifyTileSize({width: 340, height: null})).toEqual({widthClass: 'narrow', heightClass: 'auto'});
  });
});
