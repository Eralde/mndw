import {describe, expect, it} from 'vitest';
import {loadFixture} from '../../fixtures/load';
import {parsePortAppearance, portPictureColumn} from './port-appearance';

interface SampleFixture {
  member: {port: {label: string; appearance: string}[]}[];
}

describe('parsePortAppearance', () => {
  it.each([
    ['blue-rj45', {type: 'ethernet', color: 'blue', combo: 'none'}],
    ['gray-rj45', {type: 'ethernet', color: 'gray', combo: 'none'}],
    ['orange-rj45', {type: 'ethernet', color: 'orange', combo: 'none'}],
    ['yellow-rj45', {type: 'ethernet', color: 'gray', combo: 'none'}],
    ['blue-rj45/sfp', {type: 'ethernet', color: 'blue', combo: 'ethernet-sfp'}],
    ['orange-rj45/sfp', {type: 'ethernet', color: 'orange', combo: 'ethernet-sfp'}],
    ['yellow-rj45/sfp', {type: 'ethernet', color: 'gray', combo: 'ethernet-sfp'}],
    ['sfp', {type: 'sfp', color: 'gray', combo: 'none'}],
    ['default', {type: 'ethernet', color: 'gray', combo: 'none'}],
    ['', {type: 'ethernet', color: 'gray', combo: 'none'}],
    ['something-new', {type: 'ethernet', color: 'gray', combo: 'none'}],
    [null, {type: 'ethernet', color: 'gray', combo: 'none'}],
  ])('draws %j as %j', (appearance, picture) => {
    expect(parsePortAppearance(appearance)).toEqual(picture);
  });

  it('keeps every appearance value of the owner sample in the table above', () => {
    const sample = loadFixture<SampleFixture>('show-mws-member-port-appearances.json');
    const appearances = sample.member.flatMap((member) => member.port.map((port) => port.appearance));

    expect(new Set(appearances)).toEqual(
      new Set([
        'blue-rj45',
        'gray-rj45',
        'yellow-rj45',
        'orange-rj45',
        'blue-rj45/sfp',
        'orange-rj45/sfp',
        'sfp',
        'default',
      ]),
    );
  });
});

describe('portPictureColumn', () => {
  it('is wide only when the list has a combo port', () => {
    expect(portPictureColumn([{appearance: 'blue-rj45'}, {appearance: 'sfp'}, {appearance: null}])).toBe('single');
    expect(portPictureColumn([{appearance: 'blue-rj45'}, {appearance: 'orange-rj45/sfp'}])).toBe('combo');
    expect(portPictureColumn([])).toBe('single');
  });
});
