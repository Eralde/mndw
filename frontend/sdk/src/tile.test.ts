import {describe, expect, it} from 'vitest';
import {assertTileActions} from './tile.js';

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
