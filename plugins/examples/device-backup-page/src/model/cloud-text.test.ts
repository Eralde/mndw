import {describe, expect, it} from 'vitest';
import {copyTimeOfName, describeCloudFailure, describeCloudLine} from './cloud-text';
import {en} from '../test-support/catalogs';
import {statusOf} from '../test-support/wire';

const ZONE = {name: 'UTC', known: false};

describe('a cloud failure in words', () => {
  it('names the step, the answer and the host the backend gave', () => {
    const failure = {code: 'cloud-forbidden', remoteStatus: 403, step: 'mkcol', host: 'cloud.example.test'};

    expect(describeCloudFailure(failure, false, en)).toEqual({
      text: en.t('cloud.code.cloud-forbidden'),
      detail: 'Step: creating the folder. · The server answered 403. · Server: cloud.example.test.',
    });
  });

  it('shows the host of a redirect as where it points', () => {
    const failure = {code: 'cloud-moved', remoteStatus: null, step: null, host: 'other.example.test'};

    expect(describeCloudFailure(failure, false, en).detail).toBe('It points to: other.example.test.');
  });

  it('says a failed delete is about a leftover file when old copies are not deleted', () => {
    const failure = {code: 'cloud-delete-failed', remoteStatus: null, step: null, host: null};

    expect(describeCloudFailure(failure, false, en).text).toContain('Old copies');
    expect(describeCloudFailure(failure, true, en).text).toContain('interrupted send');
  });

  it('has a sentence for a code it does not know', () => {
    const failure = {code: 'something-new', remoteStatus: null, step: 'later', host: null};

    expect(describeCloudFailure(failure, false, en)).toEqual({text: en.t('cloud.code.unknown'), detail: ''});
  });
});

describe('the time of a copy in the cloud', () => {
  it('is read from its name', () => {
    expect(copyTimeOfName('KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z'))
      .toBe('2026-12-12T20:23:06Z');
    expect(copyTimeOfName('no time here')).toBeNull();
  });
});

describe('the cloud line of the run card', () => {
  const line = (name: string, change?: (body: Record<string, any>) => void) =>
    describeCloudLine(statusOf(name, change).cloud, ZONE, en);

  it('is hidden while the cloud is off and nothing was sent', () => {
    expect(line('status-ok')).toBeNull();
  });

  it('counts the copies in the cloud and gives the time of the newest', () => {
    expect(line('status-cloud-sent')).toMatchObject({summary: '1 copy, newest Dec 12, 2026, 20:23', outcome: null});
  });

  it('says nothing was sent yet when the cloud is on and empty', () => {
    expect(line('status-cloud-s3')?.summary).toBe('Nothing sent yet');
  });

  it('gives the bytes of an upload that goes on as its progress, not as an outcome', () => {
    expect(line('status-cloud-uploading')).toMatchObject({progress: '4.1\u00a0kB of 8.2\u00a0kB', outcome: null});
  });

  it('shows when a retry waits, with the reason of the last failure', () => {
    expect(line('status-cloud-retry')?.outcome).toMatchObject({
      tone: 'warning',
      text: 'Sending to the cloud failed. Next try: Dec 13, 2026, 12:20.',
      reason: 'The disk with the copies is not connected.',
      detail: 'Step: reading the copy from the disk. · Server: cloud.example.test.',
    });
  });

  it('shows a failure nothing retries, and keeps the count of what is there', () => {
    expect(line('status-cloud-failed')).toMatchObject({
      summary: '1 copy, newest Dec 12, 2026, 20:23',
      outcome: {tone: 'error', text: 'Sending to the cloud failed. The next backup tries again.',
        reason: en.t('cloud.code.cloud-server')},
    });
  });

  it('shows the warning the last upload left', () => {
    expect(
      line('status-cloud-sent', (body) => {
        body.cloud.remote.warning = 'cloud-delete-failed';
      })?.warning,
    ).toContain('interrupted send');
  });
});
