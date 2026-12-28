import {describe, expect, it, vi} from 'vitest';

import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {MgmtError, type UploadResult} from '../../../services/mgmt-client.js';
import {withPendingUpdate} from '../../../testing/plugin-update.js';
import {
  type UpdateAllApproval,
  type UpdateAllDeps,
  type UpdateAllRow,
  planUpdateAll,
  runUpdateAll,
} from './update-all.js';

function plugin(name: string, over: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    type: 'widget',
    name,
    version: '1.0.0',
    label: name,
    entry: 'index.js',
    source: 'registry',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend: {routes: {}},
    ...over,
  } as PluginListEntry;
}

const row = (name: string, to = '1.1.0'): UpdateAllRow => ({name, label: name.toUpperCase(), from: '1.0.0', to});

/** The answer to staging: no review asked, unless `over` says so. */
function staged(name: string, over: Parameters<typeof withPendingUpdate>[1] = {}): UploadResult {
  return {
    status: 'update',
    entry: withPendingUpdate(plugin(name), {needsApproval: false, digest: `digest-of-${name}`, ...over}),
  };
}

interface Harness {
  deps: UpdateAllDeps;
  calls: string[];
  stage: ReturnType<typeof vi.fn<UpdateAllDeps['stage']>>;
  approve: ReturnType<typeof vi.fn<UpdateAllDeps['approve']>>;
  refresh: ReturnType<typeof vi.fn<UpdateAllDeps['refresh']>>;
  discard: ReturnType<typeof vi.fn<UpdateAllDeps['discard']>>;
  list: Map<string, PluginListEntry>;
  stopAfter: {count: number};
}

function harness(names: string[]): Harness {
  const calls: string[] = [];
  const list = new Map(names.map((name) => [name, plugin(name)]));
  const stopAfter = {count: Infinity};
  const stage = vi.fn<UpdateAllDeps['stage']>((name) => {
    calls.push(`stage ${name}`);

    return Promise.resolve(staged(name));
  });
  const approve = vi.fn<UpdateAllDeps['approve']>((name, digest) => {
    calls.push(`approve ${name} ${digest}`);

    return Promise.resolve({ok: true} satisfies UpdateAllApproval);
  });
  const refresh = vi.fn<UpdateAllDeps['refresh']>(() => {
    calls.push('refresh');

    return Promise.resolve();
  });
  const discard = vi.fn<UpdateAllDeps['discard']>((name, digest) => {
    calls.push(`discard ${name} ${digest}`);

    return Promise.resolve(true);
  });
  const deps: UpdateAllDeps = {
    current: (name) => list.get(name),
    isBusy: () => false,
    stage,
    approve,
    discard: discard,
    describe: (error) => (error as Error).message,
    refusal: (reason) => `refused: ${reason}`,
    refresh,
    shouldStop: () => calls.filter((call) => call.startsWith('approve')).length >= stopAfter.count,
  };

  return {deps, calls, stage, approve, refresh, discard, list, stopAfter};
}

describe('planUpdateAll', () => {
  it('splits the offered updates by what one confirmation may cover, in the order given', () => {
    const offer = (name: string, version: string, reviewRequired: boolean): PluginListEntry =>
      plugin(name, {repositoryUpdate: {version, reviewRequired}});
    const plan = planUpdateAll([
      {item: offer('a', '1.1.0', false), label: 'A'},
      {item: plugin('none'), label: 'None'},
      {item: offer('b', '2.0.0', true), label: 'B'},
      // Staged earlier and waiting for its decision: the person's to make from the list.
      {item: withPendingUpdate(offer('c', '1.1.0', false)), label: 'C'},
      {item: offer('d', '1.2.0', false), label: 'D'},
    ]);

    expect(plan.plain).toEqual([
      {name: 'a', label: 'A', from: '1.0.0', to: '1.1.0'},
      {name: 'd', label: 'D', from: '1.0.0', to: '1.2.0'},
    ]);
    expect(plan.review.map((entry) => entry.name)).toEqual(['b', 'c']);
  });

  it.each<[string, string[] | undefined, string[] | undefined]>([
    ['keeps the reasons in the order sent', ['capabilities', 'author'], ['capabilities', 'author']],
    ['shows a changed source beside another reason', ['capabilities', 'source'], ['capabilities', 'source']],
    ['shows none when a newer daemon\'s word comes with another reason', ['author', 'a-newer-word'], undefined],
    ['shows a changed source alone', ['source'], ['source']],
    ['gives a row from an older daemon no reasons', undefined, undefined],
  ])('%s', (_rule, sent, shown) => {
    const item = plugin('a', {repositoryUpdate: {version: '1.1.0', reviewRequired: true, reasons: sent}});
    const plan = planUpdateAll([{item, label: 'A'}]);

    expect(plan.review[0]?.reasons).toEqual(shown);
  });
});

describe('runUpdateAll', () => {
  it('stages and approves one plugin after the other, approving the digest of that plugin\'s own answer', async () => {
    const {deps, calls, refresh} = harness(['a', 'b']);
    const seen: string[] = [];

    const summary = await runUpdateAll([row('a'), row('b')], deps, (current) => seen.push(current.name));

    expect(calls).toEqual(['stage a', 'approve a digest-of-a', 'stage b', 'approve b digest-of-b']);
    expect(seen).toEqual(['a', 'b']);
    expect(summary).toEqual({updated: 2, review: [], failed: [], notStarted: 0});
    // An approve reloads the list by itself; nothing was left staged, so the run reads it no more.
    expect(refresh).not.toHaveBeenCalled();
  });

  it('leaves a staged answer that asks for a review pending, reads the list once and goes on', async () => {
    const {deps, calls, stage, refresh} = harness(['a', 'b', 'c']);

    stage.mockImplementationOnce((name) => {
      calls.push(`stage ${name}`);

      return Promise.resolve(staged(name, {needsApproval: true}));
    });

    const summary = await runUpdateAll([row('a'), row('b'), row('c')], deps, () => undefined);

    expect(calls).toEqual([
      'stage a',
      'stage b',
      'approve b digest-of-b',
      'stage c',
      'approve c digest-of-c',
      'refresh',
    ]);
    expect(summary).toMatchObject({updated: 2, review: [row('a')], failed: []});
    expect(refresh).toHaveBeenCalledOnce();
  });

  it.each([
    ['another version than the one shown', (name: string) => staged(name, {version: '1.2.0'})],
    [
      'another installed version than the one shown',
      (name: string) => ({
        status: 'update' as const,
        entry: withPendingUpdate(plugin(name, {version: '1.0.5'}), {needsApproval: false}),
      }),
    ],
    [
      'a first install waiting for approval',
      (name: string) => ({status: 'pending' as const, entry: plugin(name, {approval: 'pending'})}),
    ],
  ])('does not approve %s', async (_title, answer) => {
    const {deps, calls, stage} = harness(['a']);

    stage.mockImplementation((name) => {
      calls.push(`stage ${name}`);

      return Promise.resolve(answer(name));
    });

    const summary = await runUpdateAll([row('a')], deps, () => undefined);

    expect(calls).toEqual(['stage a', 'refresh']);
    expect(summary.review).toEqual([row('a')]);
  });

  it('collects a failure per plugin and goes on with the next one', async () => {
    const {deps, calls, stage, approve} = harness(['a', 'b', 'c']);

    stage.mockImplementationOnce(() => Promise.reject(new MgmtError('daemon wording', 'REPOSITORY_VERSION_NOT_FOUND')));
    approve.mockImplementationOnce(() =>
      Promise.resolve({ok: false, message: 'The update changed.', stop: false} satisfies UpdateAllApproval)
    );

    const summary = await runUpdateAll([row('a'), row('b'), row('c')], deps, () => undefined);

    expect(calls).toEqual(['stage b', 'stage c', 'approve c digest-of-c', 'refresh']);
    expect(summary.updated).toBe(1);
    expect(summary.failed).toEqual([
      {row: row('a'), error: 'daemon wording'},
      {row: row('b'), error: 'The update changed.'},
    ]);
  });

  it.each([
    ['the session is lost', new MgmtError('x', 'UNAUTHORIZED', undefined, 401)],
    ['the disk is full', new MgmtError('x', 'STORAGE_FULL', undefined, 507)],
    ['the catalog is gone', new MgmtError('x', 'REPOSITORY_UNAVAILABLE', undefined, 503)],
    ['the daemon does not answer', new TypeError('Failed to fetch')],
    ['the device does not respond', new DOMException('timeout', 'TimeoutError')],
  ])('stops before the next plugin when %s, and says so for the plugin it stopped on', async (_title, error) => {
    const {deps, calls, stage} = harness(['a', 'b']);

    stage.mockImplementation((name) => {
      calls.push(`stage ${name}`);

      return Promise.reject(error);
    });

    const summary = await runUpdateAll([row('a'), row('b')], deps, () => undefined);

    // The next plugin would fail alike, so nothing is read or tried again: the run names what it did not start.
    expect(calls).toEqual(['stage a']);
    expect(summary.failed.map((entry) => entry.row.name)).toEqual(['a']);
    expect(summary.notStarted).toBe(1);
  });

  it('stops after an approve whose outcome is unknown', async () => {
    const {deps, calls, approve} = harness(['a', 'b']);

    approve.mockImplementation((name) => {
      calls.push(`approve ${name}`);

      return Promise.resolve({ok: false, message: 'Confirming plugin state…', stop: true});
    });

    const summary = await runUpdateAll([row('a'), row('b')], deps, () => undefined);

    expect(calls).toEqual(['stage a', 'approve a']);
    expect(summary.failed).toHaveLength(1);
    expect(summary.notStarted).toBe(1);
  });

  it('finishes the plugin it is on when asked to stop, and starts no other', async () => {
    const {deps, calls, stopAfter} = harness(['a', 'b', 'c']);

    stopAfter.count = 1;

    const summary = await runUpdateAll([row('a'), row('b'), row('c')], deps, () => undefined);

    expect(calls).toEqual(['stage a', 'approve a digest-of-a']);
    // The person closed the dialog: that is not an error, and nothing is said about the plugins left.
    expect(summary).toEqual({updated: 1, review: [], failed: [], notStarted: 0});
  });

  it.each([
    ['is gone', (list: Map<string, PluginListEntry>) => list.delete('a'), 'gone'],
    [
      'has another installed version than the one shown',
      (list: Map<string, PluginListEntry>) => list.set('a', plugin('a', {version: '1.0.5'})),
      'not-offered',
    ],
  ])('stages nothing for a plugin that %s since the dialog', async (_title, change, reason) => {
    const {deps, calls, list} = harness(['a']);

    change(list);

    const summary = await runUpdateAll([row('a')], deps, () => undefined);

    expect(calls).toEqual(['refresh']);
    expect(summary.failed).toEqual([{row: row('a'), error: `refused: ${reason}`}]);
  });

  it('stages nothing for a plugin that has an update waiting or is busy, and says why', async () => {
    const {deps, calls, list} = harness(['a', 'b']);

    list.set('a', withPendingUpdate(plugin('a')));

    const busyDeps: UpdateAllDeps = {...deps, isBusy: (name) => name === 'b'};
    const summary = await runUpdateAll([row('a'), row('b')], busyDeps, () => undefined);

    expect(calls).toEqual(['refresh']);
    expect(summary.review).toEqual([row('a')]);
    expect(summary.failed).toEqual([{row: row('b'), error: 'refused: busy'}]);
  });

  it('counts a plugin another browser has already brought to the shown version, and stages nothing for it', async () => {
    const {deps, calls, list} = harness(['a', 'b']);

    list.set('a', plugin('a', {version: '1.1.0'}));

    const summary = await runUpdateAll([row('a'), row('b')], deps, () => undefined);

    expect(calls).toEqual(['stage b', 'approve b digest-of-b']);
    expect(summary).toEqual({updated: 2, review: [], failed: [], notStarted: 0});
  });

  it('declines its own stage and counts the plugin when the answer shows it already at the shown version', async () => {
    const {deps, calls, stage} = harness(['a']);

    // The list was behind: another browser had finished the update by the time this one staged it.
    stage.mockImplementationOnce((name) => {
      calls.push(`stage ${name}`);

      return Promise.resolve({
        status: 'update',
        entry: withPendingUpdate(plugin(name, {version: '1.1.0'}), {needsApproval: false, digest: `digest-of-${name}`}),
      });
    });

    const summary = await runUpdateAll([row('a')], deps, () => undefined);

    expect(calls).toEqual(['stage a', 'discard a digest-of-a']);
    expect(summary).toEqual({updated: 1, review: [], failed: [], notStarted: 0});
  });

  it('names the plugin when its own stage over the shown version cannot be declined', async () => {
    const {deps, calls, stage, discard} = harness(['a']);

    stage.mockImplementationOnce((name) => {
      calls.push(`stage ${name}`);

      return Promise.resolve({
        status: 'update',
        entry: withPendingUpdate(plugin(name, {version: '1.1.0'}), {needsApproval: false, digest: `digest-of-${name}`}),
      });
    });
    discard.mockResolvedValueOnce(false);

    const summary = await runUpdateAll([row('a')], deps, () => undefined);

    expect(summary.updated).toBe(0);
    expect(summary.review).toEqual([row('a')]);
    expect(calls.at(-1)).toBe('refresh');
  });

  it('counts a plugin left for review that the list shows at the shown version once it is read again', async () => {
    const {deps, calls, list, refresh} = harness(['a']);

    // The other browser staged this update and has approved it since the list was read.
    list.set('a', withPendingUpdate(plugin('a')));
    refresh.mockImplementation(() => {
      calls.push('refresh');
      list.set('a', plugin('a', {version: '1.1.0'}));

      return Promise.resolve();
    });

    const summary = await runUpdateAll([row('a')], deps, () => undefined);

    expect(calls).toEqual(['refresh']);
    expect(summary).toEqual({updated: 1, review: [], failed: [], notStarted: 0});
  });

  it('counts a failed plugin that the list shows at the shown version once it is read again', async () => {
    const {deps, calls, list, stage, refresh} = harness(['a', 'b']);

    stage.mockImplementationOnce((name) => {
      calls.push(`stage ${name}`);

      return Promise.reject(new MgmtError('The backend is being updated.', 'BACKEND_UNAVAILABLE', undefined, 502));
    });
    refresh.mockImplementation(() => {
      calls.push('refresh');
      // The other browser finished the update while this run was on the next plugin.
      list.set('a', plugin('a', {version: '1.1.0'}));

      return Promise.resolve();
    });

    const summary = await runUpdateAll([row('a'), row('b')], deps, () => undefined);

    expect(calls).toEqual(['stage a', 'stage b', 'approve b digest-of-b', 'refresh']);
    expect(summary).toEqual({updated: 2, review: [], failed: [], notStarted: 0});
  });

  it('keeps a failure when the list still shows the old version: the other browser is not done yet', async () => {
    const {deps, calls, stage} = harness(['a']);

    stage.mockImplementationOnce((name) => {
      calls.push(`stage ${name}`);

      return Promise.reject(new MgmtError('The backend is being updated.', 'BACKEND_UNAVAILABLE', undefined, 502));
    });

    const summary = await runUpdateAll([row('a')], deps, () => undefined);

    expect(calls).toEqual(['stage a', 'refresh']);
    expect(summary.updated).toBe(0);
    expect(summary.failed).toEqual([{row: row('a'), error: 'The backend is being updated.'}]);
  });

  it.each([
    ['two in a row', [true, true, false, false], ['a', 'b'], 2],
    ['one between good updates', [true, false, true, false], ['a', 'c'], 0],
  ])('treats failed downloads: %s', async (_title, fails, failedNames, notStarted) => {
    const {deps, calls, stage} = harness(['a', 'b', 'c', 'd']);
    let attempt = 0;

    stage.mockImplementation((name) => {
      calls.push(`stage ${name}`);

      attempt += 1;

      return fails[attempt - 1]
        ? Promise.reject(new MgmtError('no archive', 'REPOSITORY_DOWNLOAD_FAILED'))
        : Promise.resolve(staged(name));
    });

    const summary = await runUpdateAll(['a', 'b', 'c', 'd'].map((name) => row(name)), deps, () => undefined);

    expect(summary.failed.map((entry) => entry.row.name)).toEqual(failedNames);
    expect(summary.notStarted).toBe(notStarted);
    expect(summary.updated).toBe(4 - failedNames.length - notStarted);
  });
});
