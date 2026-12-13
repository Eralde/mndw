import {describe, expect, it} from 'vitest';
import {createTestBackend} from '@mndw/sdk/testing';
import {type Answer, golden, previewBody, responseOf} from '../test-support/wire';
import {BackupAnswerError, BackupClient, downloadUrl} from './backup-client';

const NAME = 'KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z';

describe('the download link', () => {
  it('points at the plugin route, so the browser downloads it with its own session cookie', () => {
    expect(downloadUrl(NAME)).toBe(`/api/plugins/device-backup-page/download?name=${NAME}`);
  });

  it('escapes what a name cannot carry in a query', () => {
    expect(downloadUrl('a b&c=d')).toBe('/api/plugins/device-backup-page/download?name=a%20b%26c%3Dd');
  });
});

describe('the backend answers as the page reads them', () => {
  const errors = golden<Record<string, Answer>>('errors');
  const backend = createTestBackend({
    'status': responseOf(golden<Answer>('status-ok')),
    'disks': responseOf(golden<Answer>('disks')),
    'copies': responseOf(golden<Answer>('copies')),
    'settings': responseOf(errors['settings-bad-cron']),
    'schedule-preview': (call) => ({...previewBody((call.options.body as {cron: string}).cron)}),
    'run': responseOf(errors['run-no-disk']),
    'delete-copy': responseOf(errors['delete-not-found']),
  });
  const client = new BackupClient(backend);

  it('reads the status, the disks and the copies', async () => {
    const status = await client.status();
    const disks = await client.disks();
    const copies = await client.copies();

    expect(status.settings).toMatchObject({enabled: true, cron: '30 3 * * *', keepLocal: 7});
    expect(status.last).toMatchObject({ok: true, size: 33_902_592});
    expect(status.next).toBe('2026-12-14T03:30:00Z');
    expect(disks).toMatchObject({ok: true, value: [{uuid: 'd4d01d6d-bba0-45dd-adcd-16c9ea80c1d0', entware: true}]});
    expect(copies).toMatchObject({ok: true, value: {diskPresent: true}});
    expect(copies.ok && copies.value.copies.map((copy) => copy.unconfirmed)).toEqual([false, true]);
  });

  it('keeps the parser\'s error of a refused settings save', async () => {
    const reply = await client.saveSettings({enabled: true, cron: '0 25 * * *', keepLocal: 7, disk: 'x',
      subfolder: 'y'});

    expect(reply).toMatchObject({
      ok: false,
      failure: {status: 400, code: 'bad-cron', field: 'cron',
        schedule: {code: 'out-of-range', field: 'hour', min: 0, max: 23}},
    });
  });

  it('turns a refused request into a failure with its code', async () => {
    expect(await client.run()).toMatchObject({ok: false, failure: {status: 409, code: 'no-disk'}});
    expect(await client.deleteCopy('nothing')).toMatchObject({ok: false, failure: {status: 404, code: 'not-found'}});
  });

  it('gives a text the parser refuses as an answer, not an error', async () => {
    expect(await client.preview('0 25 * * *')).toMatchObject({ok: false, error: {code: 'out-of-range'}});
    expect(await client.preview('0 4 * * 1')).toMatchObject({ok: true, fields: {dow: [1]}});
  });

  it('rejects when the status route is refused', async () => {
    const refusing = new BackupClient(createTestBackend({status: new Response('{"ok":false}', {status: 500})}));

    await expect(refusing.status()).rejects.toBeInstanceOf(BackupAnswerError);
  });
});
