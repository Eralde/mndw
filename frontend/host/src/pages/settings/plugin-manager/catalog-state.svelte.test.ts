import {describe, expect, it, vi} from 'vitest';

import type {RepositoryCatalog} from '../../../services/repository-schema.js';
import {checkRepository} from '../repository-check.js';
import {CatalogState} from './catalog-state.svelte.js';

const catalog = {checkedAt: null, expiresAt: null, stale: false, result: 'ok', plugins: []} as RepositoryCatalog;

function stateWith(overrides: {refresh?: () => Promise<unknown>; catalog?: () => Promise<RepositoryCatalog>} = {}) {
  const getRepositoryCatalog = vi.fn(overrides.catalog ?? (() => Promise.resolve(catalog)));
  const refreshRepository = vi.fn(overrides.refresh ?? (() => Promise.resolve({})));
  const onChecked = vi.fn<(opening: boolean) => void>();
  const client = {getRepositoryCatalog, refreshRepository} as never;
  const state = new CatalogState({
    client: () => client,
    describe: (error) => (error instanceof Error ? error.message : String(error)),
    onChecked,
    busy: () => false,
    waiting: () => new Set(),
  });

  return {state, client, getRepositoryCatalog, refreshRepository, onChecked};
}

describe('CatalogState', () => {
  it('asks the repository once when opened, and a read of the stored copy never asks it', async () => {
    const {state, refreshRepository, getRepositoryCatalog, onChecked} = stateWith();

    state.open();
    await vi.waitFor(() => expect(onChecked).toHaveBeenCalledOnce());

    getRepositoryCatalog.mockClear();
    await state.reload();

    expect(refreshRepository).toHaveBeenCalledOnce();
    expect(getRepositoryCatalog).toHaveBeenCalledOnce();
    expect(onChecked).toHaveBeenCalledOnce();
    // Only the check that opening the tab starts is told as the opening one.
    expect(onChecked).toHaveBeenCalledWith(true);

    await state.check();

    expect(onChecked).toHaveBeenLastCalledWith(false);
  });

  it('is not told when the check could not run, and skips a check while another runs unless forced', async () => {
    let finish: (value: unknown) => void = () => undefined;
    const {state, refreshRepository, onChecked} = stateWith();

    refreshRepository.mockRejectedValueOnce(new Error('daemon down'));
    await state.check();

    expect(state.checkError).toBe('daemon down');
    expect(onChecked).not.toHaveBeenCalled();

    refreshRepository.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

    const first = state.check();

    await state.check();

    expect(refreshRepository).toHaveBeenCalledTimes(2);

    const forced = state.check(true);

    expect(refreshRepository).toHaveBeenCalledTimes(3);

    finish({});
    await Promise.all([first, forced]);

    // Both checks ended; only the latest tells the page.
    expect(onChecked).toHaveBeenCalledOnce();
  });

  it('says why the stored copy could not be read, and nothing after it is disposed', async () => {
    const {state, getRepositoryCatalog} = stateWith({catalog: () => Promise.reject(new Error('no copy'))});

    await state.reload();

    expect(state.loadError).toBe('no copy');
    expect(state.loading).toBe(false);

    state.dispose();
    getRepositoryCatalog.mockResolvedValue(catalog);
    await state.reload();

    expect(state.catalog).toBeNull();
  });

  it('clears a read error with the next good read', async () => {
    const {state, getRepositoryCatalog} = stateWith({catalog: () => Promise.reject(new Error('no copy'))});

    await state.reload();

    expect(state.loadError).toBe('no copy');

    getRepositoryCatalog.mockResolvedValue(catalog);
    await state.reload();

    expect(state.loadError).toBe('');
    expect(state.catalog).toBe(catalog);
  });

  it('keeps the answer of the newer read when an older one comes later', async () => {
    const answers: Array<(value: RepositoryCatalog) => void> = [];
    const newer = {...catalog, result: 'ok'} as RepositoryCatalog;
    const older = {...catalog, result: 'never'} as RepositoryCatalog;
    const {state} = stateWith({catalog: () => new Promise<RepositoryCatalog>((resolve) => answers.push(resolve))});
    const first = state.reload();
    const second = state.reload();

    answers[1]?.(newer);
    await second;
    answers[0]?.(older);
    await first;

    expect(state.catalog).toBe(newer);
  });

  it('waits for a check another part of the settings started instead of asking twice', async () => {
    let finish: (value: unknown) => void = () => undefined;
    const {state, client, refreshRepository, onChecked} = stateWith();

    refreshRepository.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

    const other = checkRepository(client);
    const own = state.check();

    expect(refreshRepository).toHaveBeenCalledOnce();

    finish({});
    await Promise.all([other, own]);

    expect(onChecked).toHaveBeenCalledOnce();
  });

  describe('checkFailed', () => {
    const answer = (result: RepositoryCatalog['result']): () => Promise<RepositoryCatalog> => () =>
      Promise.resolve({...catalog, result});

    it.each(
      [
        'unreachable',
        'tls-roots-missing',
        'clock-not-set',
        'bad-signature',
        'invalid',
        'unsupported-format',
        'older-than-seen',
      ] as const,
    )('is true after a check whose result is %s', async (result) => {
      const {state} = stateWith({catalog: answer(result)});

      await state.check();

      expect(state.checkFailed).toBe(true);
    });

    it('is true after a check whose request failed, and goes away after one that worked', async () => {
      const {state, refreshRepository} = stateWith();

      refreshRepository.mockRejectedValueOnce(new Error('daemon down'));
      await state.check();

      expect(state.checkFailed).toBe(true);

      await state.check();

      expect(state.checkFailed).toBe(false);
    });

    it('goes away after a check that worked, when the failure was a result', async () => {
      const results: RepositoryCatalog['result'][] = ['unreachable', 'ok'];
      const {state} = stateWith({catalog: () => Promise.resolve({...catalog, result: results.shift() ?? 'ok'})});

      await state.check();
      expect(state.checkFailed).toBe(true);

      await state.check();
      expect(state.checkFailed).toBe(false);
    });

    it('stays false until the stored result the check left has been read, when the old one was a failure', async () => {
      const results: RepositoryCatalog['result'][] = ['unreachable', 'ok'];
      let release: () => void = () => undefined;
      let hold = false;
      const {state} = stateWith({
        catalog: async () => {
          if (hold) {
            await new Promise<void>((resolve) => (release = resolve));
          }

          return {...catalog, result: results.shift() ?? 'ok'};
        },
      });

      await state.check();
      expect(state.checkFailed).toBe(true);

      hold = true;

      const second = state.check();

      await vi.waitFor(() => expect(state.checking).toBe(false));

      // The check worked; its stored result is still on the way.
      expect(state.checkFailed).toBe(false);

      release();
      await second;

      expect(state.checkFailed).toBe(false);
    });

    it.each(['ok', 'never', 'not-configured'] as const)('is false for the result %s', async (result) => {
      const {state} = stateWith({catalog: answer(result)});

      await state.check();

      expect(state.checkFailed).toBe(false);
    });

    it('is false before the first check has an answer', () => {
      const {state} = stateWith();

      expect(state.checkFailed).toBe(false);
    });

    it('is false while a check runs, even when the last one failed', async () => {
      let finish: (value: unknown) => void = () => undefined;
      const {state, refreshRepository} = stateWith({catalog: answer('unreachable')});

      await state.check();
      expect(state.checkFailed).toBe(true);

      refreshRepository.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      const running = state.check();

      expect(state.checking).toBe(true);
      expect(state.checkFailed).toBe(false);

      finish({});
      await running;

      expect(state.checkFailed).toBe(true);
    });

    it('is false when no repository is set, even if the request failed', async () => {
      const {state, refreshRepository} = stateWith({catalog: answer('not-configured')});

      refreshRepository.mockRejectedValueOnce(new Error('daemon down'));
      await state.check();

      expect(state.checkError).toBe('daemon down');
      expect(state.checkFailed).toBe(false);
    });
  });
});
