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

  it('accepts a valid set', () => {
    expect(() => assertTileActions([action])).not.toThrow();
  });

  it('uses the tile API name in its default errors', () => {
    expect(() => assertTileActions(null)).toThrow('tile.setActions() requires an array.');
  });

  it('uses a supplied page API name in its errors', () => {
    expect(() => assertTileActions(null, 'page.setActions()')).toThrow('page.setActions() requires an array.');
  });
});
