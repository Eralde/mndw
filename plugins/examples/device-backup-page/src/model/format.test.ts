import {describe, expect, it} from 'vitest';
import {en, ru} from '../test-support/catalogs';
import {diskName, formatInstant, formatSeconds, formatSize, formatWallClock} from './format';

describe('times in the router zone', () => {
  it('shows the wall clock of a run time as the router writes it', () => {
    expect(formatWallClock('2026-12-15T03:30:00+01:00', en)).toBe('Tue, Dec 15, 03:30');
    expect(formatWallClock('2026-07-15T03:30:00+02:00', en)).toBe('Wed, Jul 15, 03:30');
    expect(formatWallClock('2026-12-15T03:30:00Z', en)).toBe('Tue, Dec 15, 03:30');
  });

  it('leaves a text that is not a time alone', () => {
    expect(formatWallClock('soon', en)).toBe('soon');
    expect(formatInstant('soon', {name: 'UTC', known: false}, en)).toBe('soon');
  });

  it('moves a moment into the router zone, or UTC when the zone is not known', () => {
    expect(formatInstant('2026-12-13T03:30:14Z', {name: 'Europe/Brussels', known: true}, en)).toBe(
      'Dec 13, 2026, 04:30',
    );
    expect(formatInstant('2026-12-13T03:30:14Z', {name: 'Europe/Brussels', known: false}, en)).toBe(
      'Dec 13, 2026, 03:30',
    );
    expect(formatInstant('2026-12-13T03:30:14Z', {name: 'Not/AZone', known: true}, en)).toBe('Dec 13, 2026, 03:30');
  });

  it('shows a duration in short units', () => {
    expect(formatSeconds(14_000, en)).toBe('14s');
    expect(formatSeconds(94_000, en)).toBe('1m 34s');
  });
});

describe('the disk name', () => {
  it('takes the label, then the make and model, then the file system', () => {
    expect(diskName({label: 'Backups', manufacturer: 'Samsung', product: 'T7', fsType: 'ext4'})).toBe('Backups');
    expect(diskName({label: '', manufacturer: 'Samsung', product: 'T7', fsType: 'ext4'})).toBe('Samsung T7');
    expect(diskName({label: '', manufacturer: '', product: '', fsType: 'ext4'})).toBe('ext4');
  });
});

describe('a size', () => {
  it.each([[en, 12_300_000], [ru, 12_300_000], [en, 10]])(
    'never breaks between the number and the unit',
    (i18n, bytes) => {
      const text = formatSize(bytes, i18n);

      expect(text).toMatch(/\d\u00a0\S+$/);
      expect(text).not.toContain(' ');
    },
  );
});
