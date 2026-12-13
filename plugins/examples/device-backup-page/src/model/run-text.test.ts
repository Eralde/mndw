import {describe, expect, it} from 'vitest';
import {en, ru} from '../test-support/catalogs';
import type {LastRun} from './api';
import {statusOf} from '../test-support/wire';
import {RUN_CODES, describeLastRun} from './run-text';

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
