import {describe, expect, it} from 'vitest';
import {en, ru} from '../test-support/catalogs';
import type {LastRun} from './api';
import {statusOf} from '../test-support/wire';
import {RUN_CODES, describeLastRun, runBlocker, runTone} from './run-text';

const lastOf = (name: string): LastRun => {
  const last = statusOf(name).last;

  if (last === null) {
    throw new Error(`${name} has no last run`);
  }

  return last;
};

const failed = lastOf('status-failed');
const succeeded = lastOf('status-ok');

describe('the last run in words', () => {
  it('says a run that saved a copy succeeded', () => {
    expect(describeLastRun(succeeded, en)).toEqual({tone: 'success', text: 'Backup saved'});
    expect(describeLastRun(succeeded, ru)).toEqual({tone: 'success', text: 'Копия сохранена'});
  });

  it.each(RUN_CODES.filter((code) => code !== 'copy-failed'))('words the failure %s', (code) => {
    const result = describeLastRun({...failed, code, message: null}, en);

    expect(result.tone).toBe('error');
    expect(result.text).not.toMatch(/^run\.|\{/);
    expect(describeLastRun({...failed, code, message: null}, ru).text).not.toMatch(/^run\.|\{/);
  });

  it('adds the router\'s own words to a failed copy, when it gave any', () => {
    expect(describeLastRun(failed, en).text).toBe('The router could not write the backup: no space left on device');
    expect(describeLastRun({...failed, message: null}, en).text).toBe('The router could not write the backup');
  });

  it('calls a timeout that kept a file a warning, not a success', () => {
    const kept = describeLastRun({...failed, code: 'timeout', unconfirmed: true}, en);

    expect(kept.tone).toBe('warning');
    expect(kept.text).toContain('did not confirm');
  });

  it('words a code it does not know in general terms', () => {
    expect(describeLastRun({...failed, code: 'something-new', message: null}, en).text).toBe('The backup failed');
    expect(describeLastRun({...failed, code: null, message: null}, en).text).toBe('The backup failed');
  });
});

describe('the tone of the last run', () => {
  it('is success for a confirmed copy, warning for a kept unconfirmed one and error otherwise', () => {
    expect(runTone(succeeded)).toBe('success');
    expect(runTone({...failed, ok: false, unconfirmed: true})).toBe('warning');
    expect(runTone(failed)).toBe('error');
  });
});

describe('what keeps "Back up now" off', () => {
  const status = statusOf('status-ok');
  const away = {diskPresent: false};

  it('names the first thing missing, in the order the page lists them', () => {
    expect(runBlocker(null, 'set', null)).toBe('no-disk');
    expect(runBlocker({...status, settings: {...status.settings, disk: ''}}, 'not-set', away)).toBe('no-disk');
    expect(runBlocker(status, 'not-set', away)).toBe('no-password');
    expect(runBlocker(status, 'unsupported', away)).toBe('unsupported');
    expect(runBlocker(status, 'set', away)).toBe('disk-away');
  });

  it('lets a run start when the key is set or not known and the disk is there or not read', () => {
    expect(runBlocker(status, 'set', {diskPresent: true})).toBeNull();
    expect(runBlocker(status, 'unknown', null)).toBeNull();
    expect(runBlocker(status, null, null)).toBeNull();
  });
});
