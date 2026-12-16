import {describe, expect, it} from 'vitest';
import type {CopiesAnswer, CopyInfo} from './api';
import {secretIsKept, sendBlocker} from './cloud-form';
import {statusOf} from '../test-support/wire';

const copy = (change: Partial<CopyInfo>): CopyInfo => ({
  name: 'a',
  size: 1,
  time: '2026-12-12T20:23:06Z',
  unconfirmed: false,
  cloudAt: null,
  ...change,
});
const copies = (list: CopyInfo[], diskPresent = true): CopiesAnswer => ({
  diskPresent,
  copies: list,
  freeBytes: null,
  neededBytes: null,
});

describe('why Send now is off', () => {
  const blocker = (change: (body: Record<string, any>) => void, list: CopiesAnswer | null) =>
    sendBlocker(statusOf('status-cloud-sent', change), list);
  const idle = (): void => undefined;

  it.each([
    [
      'the cloud is off',
      (body: Record<string, any>) => {
        body.cloud.settings.enabled = false;
      },
      copies([copy({})]),
      'cloud-off',
    ],
    [
      'a backup is running',
      (body: Record<string, any>) => {
        body.run = {running: true, phase: 'copying', elapsedSec: 1};
      },
      copies([copy({})]),
      'busy',
    ],
    [
      'a send goes on',
      (body: Record<string, any>) => {
        body.cloud.upload = {name: 'a', bytes: 1, size: 2};
      },
      copies([copy({})]),
      'cloud-sending',
    ],
    [
      'a send waits for a retry',
      (body: Record<string, any>) => {
        body.cloud.pending = {retryAt: '2026-12-13T12:20:00Z'};
      },
      copies([copy({})]),
      'cloud-retry',
    ],
    [
      'no disk is chosen',
      (body: Record<string, any>) => {
        body.settings.disk = '';
      },
      null,
      'cloud-no-copy',
    ],
    [
      'the last run made a copy the list does not hold yet, so the newest one listed says nothing about it',
      (body: Record<string, any>) => {
        body.last = {trigger: 'manual', startedAt: '2026-12-14T03:30:00Z', finishedAt: '2026-12-14T03:30:14Z', ok: true,
          durationMs: 14000, size: 1, name: 'KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-14T03-30-00.000Z'};
      },
      copies([copy({name: 'new', time: '2026-12-13T20:00:00Z', cloudAt: '2026-12-13T21:00:00Z'})]),
      null,
    ],
    ['the disk is away', idle, copies([copy({})], false), 'cloud-disk-away'],
    ['there is no copy', idle, copies([]), 'cloud-no-copy'],
    ['every copy is unconfirmed', idle, copies([copy({unconfirmed: true})]), 'cloud-no-copy'],
    [
      'the newest confirmed copy is in the cloud',
      idle,
      copies([
        copy({name: 'new', time: '2026-12-13T20:00:00Z', cloudAt: '2026-12-13T21:00:00Z'}),
        copy({name: 'old', time: '2026-12-12T20:00:00Z'}),
      ]),
      'cloud-sent',
    ],
    [
      'an older copy is not in the cloud, but the newest is not either',
      idle,
      copies([
        copy({name: 'old', time: '2026-12-12T20:00:00Z', cloudAt: '2026-12-12T21:00:00Z'}),
        copy({name: 'new', time: '2026-12-13T20:00:00Z'}),
      ]),
      null,
    ],
    ['the list is not known, so the backend decides', idle, null, null],
  ])('says so when %s', (_name, change, list, expected) => {
    expect(blocker(change, list)).toBe(expected);
  });
});

describe('when the stored secret still belongs to the form', () => {
  const saved = statusOf('status-cloud-s3').cloud.settings;
  const form = {kind: 's3', url: '', endpoint: 'https://s3.example.test', bucket: 'router-backups'};

  it('keeps it for the saved address and bucket, also when the bucket has a space around it', () => {
    expect(secretIsKept(saved, form)).toBe(true);
    expect(secretIsKept(saved, {...form, bucket: ' router-backups '})).toBe(true);
  });

  it.each([
    ['the bucket changed', {bucket: 'another'}],
    ['the host changed', {endpoint: 'https://s3.other.test'}],
    ['the kind changed', {kind: 'webdav'}],
  ])('asks again when %s', (_name, change) => {
    expect(secretIsKept(saved, {...form, ...change})).toBe(false);
  });
});
