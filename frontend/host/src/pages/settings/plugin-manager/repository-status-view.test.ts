import {describe, expect, it} from 'vitest';

import type {RepositoryResult} from '../../../services/repository-schema.js';
import {type RepositoryStateInput, repositoryStateView} from './repository-status-view.js';

const EXPIRES = '2027-06-18T10:00:00Z';

const input = (result: RepositoryResult, over: Partial<RepositoryStateInput> = {}): RepositoryStateInput => ({
  result,
  stale: false,
  expiresAt: null,
  ...over,
});

describe('repositoryStateView', () => {
  it.each(
    [
      ['never', 'settings.plugin-manager.catalog.state.never', 'info'],
      ['not-configured', 'settings.plugin-manager.catalog.state.not-configured', 'info'],
      ['unreachable', 'settings.plugin-manager.catalog.state.unreachable', 'danger'],
      ['tls-roots-missing', 'settings.plugin-manager.catalog.state.tls-roots-missing', 'danger'],
      ['clock-not-set', 'settings.plugin-manager.catalog.state.clock-not-set', 'danger'],
      ['bad-signature', 'settings.plugin-manager.catalog.state.bad-signature', 'danger'],
      ['invalid', 'settings.plugin-manager.catalog.state.invalid', 'danger'],
      ['unsupported-format', 'settings.plugin-manager.catalog.state.unsupported-format', 'danger'],
      ['older-than-seen', 'settings.plugin-manager.catalog.state.older-than-seen', 'danger'],
    ] as const,
  )('gives the result %s its own notice', (result, key, tone) => {
    expect(repositoryStateView(input(result)).notice).toEqual({key, tone});
  });

  it.each(['not-configured', 'unreachable', 'bad-signature', 'invalid', 'older-than-seen'] as const)(
    'points to the repository setting for the result %s',
    (result) => {
      expect(repositoryStateView(input(result)).pointsToSetting).toBe(true);
    },
  );

  it.each(['ok', 'never', 'tls-roots-missing', 'clock-not-set', 'unsupported-format'] as const)(
    'does not point to the repository setting for the result %s',
    (result) => {
      expect(repositoryStateView(input(result)).pointsToSetting).toBe(false);
    },
  );

  it('says nothing about a check that went well', () => {
    expect(repositoryStateView(input('ok', {expiresAt: EXPIRES}))).toEqual({
      notice: undefined,
      copy: undefined,
      showCatalog: true,
      pointsToSetting: false,
    });
  });

  it('keeps the list and gives the date when an offline device has a stored copy', () => {
    const view = repositoryStateView(input('unreachable', {expiresAt: EXPIRES}));

    expect(view.showCatalog).toBe(true);
    expect(view.notice).toEqual({key: 'settings.plugin-manager.catalog.state.unreachable', tone: 'warning'});
    expect(view.copy).toEqual({key: 'settings.plugin-manager.catalog.state.copy-valid-until', tone: 'info',
      date: EXPIRES});
  });

  it('shows the date of a stale stored copy, also when the check itself went well', () => {
    expect(repositoryStateView(input('unreachable', {stale: true, expiresAt: EXPIRES})).copy).toEqual({
      key: 'settings.plugin-manager.catalog.state.stale',
      tone: 'warning',
      date: EXPIRES,
    });
    expect(repositoryStateView(input('ok', {stale: true, expiresAt: EXPIRES})).copy?.date).toBe(EXPIRES);
  });

  it('hides the list when no repository is set or nothing verified is stored', () => {
    expect(repositoryStateView(input('not-configured')).showCatalog).toBe(false);
    expect(repositoryStateView(input('never')).showCatalog).toBe(false);
    expect(repositoryStateView(input('bad-signature')).showCatalog).toBe(false);
    expect(repositoryStateView(input('unreachable')).copy).toBeUndefined();
  });

  it('keeps the stored copy after a failed check of any kind', () => {
    for (
      const result of ['tls-roots-missing', 'clock-not-set', 'bad-signature', 'invalid', 'unsupported-format'] as const
    ) {
      expect(repositoryStateView(input(result, {expiresAt: EXPIRES})).showCatalog).toBe(true);
    }
  });
});
