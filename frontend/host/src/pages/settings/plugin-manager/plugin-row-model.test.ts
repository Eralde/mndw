import {describe, expect, it} from 'vitest';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {
  backendStopDetails,
  controllerTokenIssue,
  deriveRowStatus,
  serviceBackendNotRunning,
  withdrawnView,
} from './plugin-row-model.js';

type Runtime = NonNullable<PluginListEntry['runtime']>;

function entry(over: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    type: 'widget',
    name: 'demo',
    version: '1.0.0',
    label: 'Demo',
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend: {routes: {}},
    ...over,
  } as PluginListEntry;
}

const runtime = (state: Runtime['state'], extra: Partial<Runtime> = {}): Runtime => ({
  state,
  restartCount: 0,
  consecutiveFailures: 0,
  ...extra,
});
const service = {review: {kind: 'service'}} as Partial<PluginListEntry>;
const exec = {review: {kind: 'exec'}} as Partial<PluginListEntry>;
const noGrant = [{capability: 'persistent-rci-session:write', reason: 'not-granted'}] as const;
const noFailure = {showLoadFailure: false, loadFailureReason: undefined};

describe('deriveRowStatus', () => {
  it('reports a plugin the device cannot run as unavailable, enabled or not, ahead of every runtime state', () => {
    const routerMode = [{capability: 'mws-controller', reason: 'prerequisite-unavailable',
      prerequisite: 'router-mode'}] as const;

    expect(
      deriveRowStatus(entry({...service, runtime: runtime('blocked')}), routerMode, noFailure),
    ).toEqual({
      kind: 'unavailable',
      tone: 'disabled',
    });
    expect(deriveRowStatus(entry({enabled: false, ...service, runtime: runtime('disabled')}), routerMode, noFailure))
      .toEqual({
        kind: 'unavailable',
        tone: 'disabled',
      });
  });

  it('shows approval status for a pending disabled plugin', () => {
    expect(
      deriveRowStatus(entry({approval: 'pending', enabled: false, runtime: runtime('not-approved')}), [], noFailure),
    ).toMatchObject({kind: 'not-approved', tone: 'warning'});
  });

  it.each(
    [
      [
        'disabled',
        entry({enabled: false, ...service, runtime: runtime('disabled')}),
        'disabled',
        'disabled',
      ],
      ['a plugin without a backend', entry(), 'running', 'running'],
      ['a ready backend', entry({...service, runtime: runtime('ready')}), 'running', 'running'],
      [
        'an idle exec plugin with ready runtime status',
        entry({...exec, runtime: runtime('ready')}),
        'enabled',
        'running',
      ],
      ['a starting backend', entry({...service, runtime: runtime('starting')}), 'starting', 'warning'],
      [
        'a backend waiting for a slot',
        entry({...service, runtime: runtime('unavailable', {reason: 'capacity'})}),
        'capacity',
        'warning',
      ],
      [
        'a restarting backend',
        entry({...service, runtime: runtime('unavailable', {reason: 'backoff'})}),
        'restarting',
        'warning',
      ],
      [
        'an incompatible backend',
        entry({...service, runtime: runtime('incompatible', {compatible: false})}),
        'incompatible',
        'warning',
      ],
      ['a blocked backend', entry({...service, runtime: runtime('blocked')}), 'blocked', 'warning'],
      ['a backend under maintenance', entry({...service, runtime: runtime('maintenance')}), 'maintenance', 'warning'],
      ['a failed backend', entry({...service, runtime: runtime('unavailable', {reason: 'failed'})}), 'error', 'failed'],
      [
        'a service stopped with no blockers',
        entry({...service, runtime: runtime('unavailable')}),
        'stopped',
        'warning',
      ],
    ] as const,
  )('%s', (_name, item, kind, tone) => {
    expect(deriveRowStatus(item, [], noFailure)).toMatchObject({kind, tone});
  });

  it('shows activation blockers as waiting over the blocked runtime state', () => {
    expect(deriveRowStatus(entry({...service, runtime: runtime('blocked')}), noGrant, noFailure)).toMatchObject({
      kind: 'waiting',
      tone: 'warning',
    });
  });

  it('shows Starting instead of maintenance during an in-flight restart', () => {
    expect(
      deriveRowStatus(
        entry({...service, runtime: runtime('maintenance')}),
        [],
        {...noFailure, restarting: true},
      ),
    ).toMatchObject({kind: 'starting', tone: 'warning'});
  });

  it('puts an error above everything but disabled', () => {
    const failed = entry({...service, runtime: runtime('unavailable')});

    expect(deriveRowStatus(failed, noGrant, {showLoadFailure: true, loadFailureReason: 'did not load'})).toEqual({
      kind: 'error',
      tone: 'failed',
      reason: 'did not load',
    });
    expect(
      deriveRowStatus(
        entry({...service, runtime: runtime('unavailable', {reason: 'failed', lastError: ' exit 1 \n'})}),
        [],
        noFailure,
      ),
    )
      .toEqual({kind: 'error', tone: 'failed', reason: 'exit 1'});
    expect(deriveRowStatus(entry({enabled: false}), noGrant, {showLoadFailure: true, loadFailureReason: 'x'}).kind)
      .toBe('disabled');
  });

  it('ignores blockers on a disabled plugin', () => {
    expect(deriveRowStatus(entry({enabled: false}), noGrant, noFailure)).toMatchObject({kind: 'disabled'});
  });
});

describe('serviceBackendNotRunning', () => {
  it.each(
    [
      ['off', {enabled: false}],
      ['crashed', {runtime: runtime('unavailable', {reason: 'failed'})}],
      ['in back-off', {runtime: runtime('unavailable', {reason: 'backoff'})}],
      ['blocked', {runtime: runtime('blocked')}],
      ['capacity', {runtime: runtime('unavailable', {reason: 'capacity'})}],
      ['stopped', {runtime: runtime('unavailable')}],
      ['incompatible', {runtime: runtime('incompatible')}],
      ['disabled', {runtime: runtime('disabled')}],
    ] as const,
  )('counts a service backend that is %s as not running', (_name, over) => {
    expect(serviceBackendNotRunning(entry({...service, ...over}))).toBe(true);
  });

  it('treats ready, starting, maintenance and an unknown runtime as no warning', () => {
    expect(serviceBackendNotRunning(entry({...service, runtime: runtime('ready')}))).toBe(false);
    expect(serviceBackendNotRunning(entry({...service, runtime: runtime('starting')}))).toBe(false);
    expect(serviceBackendNotRunning(entry({...service, runtime: runtime('maintenance')}))).toBe(false);
    expect(serviceBackendNotRunning(entry({...service}))).toBe(false);
  });

  it('never warns for an exec plugin or one without a backend', () => {
    expect(serviceBackendNotRunning(entry({...exec, runtime: runtime('unavailable', {reason: 'failed'})}))).toBe(false);
    expect(serviceBackendNotRunning(entry({enabled: false}))).toBe(false);
  });
});

describe('deriveRowStatus with a controller token problem', () => {
  const declares = {capabilities: ['persistent-rci-session:write']} as Partial<PluginListEntry>;

  it.each(
    [
      ['ready', runtime('ready')],
      ['stopped', runtime('unavailable')],
      ['starting', runtime('starting')],
      ['backoff', runtime('unavailable', {reason: 'backoff'})],
    ] as const,
  )(
    'a %s service that uses persistent RCI waits on a rejected token',
    (_name, status) => {
      const item = entry({...service, ...declares, runtime: status});

      expect(deriveRowStatus(item, [], {...noFailure, tokenIssue: 'rejected'})).toEqual({
        kind: 'waiting',
        tone: 'warning',
      });
    },
  );

  it('ranks an error above the token problem', () => {
    const item = entry({...service, ...declares, runtime: runtime('unavailable', {reason: 'failed'})});

    expect(deriveRowStatus(item, [], {...noFailure, tokenIssue: 'missing'}).kind).toBe('error');
  });

  it('has no effect on a disabled plugin', () => {
    expect(deriveRowStatus(entry({enabled: false}), [], {...noFailure, tokenIssue: 'rejected'}).kind).toBe('disabled');
  });

  it.each(
    [
      ['invalid', 'rejected'],
      ['needs-token', 'missing'],
      ['unknown', 'missing'],
      ['supported', undefined],
      ['unsupported', undefined],
      [undefined, undefined],
    ] as const,
  )('controller support %s gives %s', (support, issue) => {
    expect(controllerTokenIssue(entry({...service, ...declares}), support)).toBe(issue);
  });

  it('only concerns enabled, approved service plugins that declare a persistent-RCI capability', () => {
    expect(controllerTokenIssue(entry({...service}), 'invalid')).toBeUndefined();
    expect(controllerTokenIssue(entry({...exec, ...declares}), 'invalid')).toBeUndefined();
    expect(controllerTokenIssue(entry({...declares}), 'invalid')).toBeUndefined();
    expect(controllerTokenIssue(entry({...service, ...declares, enabled: false}), 'invalid')).toBeUndefined();
    expect(controllerTokenIssue(entry({...service, ...declares, approval: 'pending'}), 'invalid')).toBeUndefined();
    expect(controllerTokenIssue(entry({...service, capabilities: ['events:wan']}), 'invalid')).toBeUndefined();
  });
});

describe('deriveRowStatus during a restart', () => {
  it('shows Starting instead of "Backend stopped" while a restart is in flight or just finished', () => {
    const stopped = entry({...service, runtime: runtime('unavailable')});

    expect(deriveRowStatus(stopped, [], {...noFailure, restarting: true})).toEqual({kind: 'starting', tone: 'warning'});
    expect(deriveRowStatus(stopped, [], {...noFailure, restarting: false}).kind).toBe('stopped');
  });

  it('does not hide a failure or a blocker', () => {
    const failed = entry({...service, runtime: runtime('unavailable', {reason: 'failed'})});
    const stopped = entry({...service, runtime: runtime('unavailable')});

    expect(deriveRowStatus(failed, [], {...noFailure, restarting: true}).kind).toBe('error');
    expect(deriveRowStatus(stopped, noGrant, {...noFailure, restarting: true}).kind).toBe('waiting');
  });
});

describe('backendStopDetails', () => {
  const stopped = {exit: 'exit status 1', error: 'bind: address in use', stderr: ['boom', 'bang']};
  const details = (state: Runtime['state'], extra: Partial<Runtime> = {}, over: Partial<PluginListEntry> = {}) =>
    backendStopDetails(entry({...service, runtime: runtime(state, extra), ...over}));

  it('shows the error and stderr of a failed backend, but no next attempt', () => {
    expect(details(
      'unavailable',
      {
        reason: 'failed',
        lastError: stopped.error,
        recentStderr: stopped.stderr,
        nextAttemptAt: '2026-12-07T10:00:05Z',
      },
    )).toEqual({error: stopped.error, stderr: stopped.stderr});
  });

  it('shows the real exit status when set and omits it when empty', () => {
    expect(details('unavailable', {reason: 'failed', lastExit: stopped.exit})).toEqual({exit: stopped.exit});
    expect(details('unavailable', {reason: 'failed', lastExit: ` ${stopped.exit} `, lastError: stopped.error})).toEqual(
      {
        exit: stopped.exit,
        error: stopped.error,
      },
    );
    expect(details('unavailable', {reason: 'failed', lastExit: ''})).toBeUndefined();
    expect(details('unavailable', {reason: 'failed', lastExit: '  '})).toBeUndefined();
  });

  it('adds the next attempt in backoff only', () => {
    const result = details(
      'unavailable',
      {reason: 'backoff', lastError: stopped.error, nextAttemptAt: '2026-12-07T10:00:05Z'},
    );

    expect(result?.error).toBe(stopped.error);
    expect(result?.nextAttemptAt?.toISOString()).toBe('2026-12-07T10:00:05.000Z');
  });

  it.each(['ready', 'starting'] as const)('shows nothing for a %s backend', (state) => {
    expect(details(state, {lastError: stopped.error, recentStderr: ['x']})).toBeUndefined();
  });

  it('shows nothing without a runtime or without any field', () => {
    expect(backendStopDetails(entry())).toBeUndefined();
    expect(details('unavailable', {reason: 'failed'})).toBeUndefined();
  });

  it('leaves out empty, blank and unparsable fields', () => {
    expect(
      details(
        'unavailable',
        {reason: 'failed', lastExit: ' ', lastError: ' ', recentStderr: [], nextAttemptAt: 'soon'},
      ),
    ).toBeUndefined();
    expect(details('unavailable', {reason: 'backoff', lastExit: ' ', lastError: stopped.error, nextAttemptAt: 'soon'}))
      .toEqual({
        error: stopped.error,
      });
  });

  it('keeps the last words of an enabled backend that stopped', () => {
    expect(details('unavailable', {recentStderr: ['x']})).toEqual({stderr: ['x']});
  });

  it('shows nothing for a disabled plugin: its stderr is from an ordinary earlier run', () => {
    expect(details('unavailable', {recentStderr: ['x']}, {enabled: false})).toBeUndefined();
  });

  it('does not repeat the error the status label already shows', () => {
    const item = entry({...service,
      runtime: runtime('unavailable', {reason: 'failed', lastError: stopped.error, recentStderr: ['x']})});

    expect(backendStopDetails(item, stopped.error)).toEqual({stderr: ['x']});
    expect(backendStopDetails(item, 'another reason')).toEqual({error: stopped.error, stderr: ['x']});
  });
});

describe('withdrawnView', () => {
  const registry = {source: 'registry'} as Partial<PluginListEntry>;

  it('is absent unless the repository withdrew the installed version', () => {
    expect(withdrawnView(entry({...registry, repositoryUpdate: {version: '1.1.0', reviewRequired: false}})))
      .toBeUndefined();
  });

  it('carries the installed version, the reason, the security flag and the newer version when there is one', () => {
    const withdrawn = {reason: 'Corrupts the saved settings', security: true};

    expect(withdrawnView(entry({...registry, version: '2.0.0', withdrawn}))).toEqual({
      version: '2.0.0',
      reason: 'Corrupts the saved settings',
      security: true,
      newerVersion: undefined,
    });
    expect(
      withdrawnView(entry({...registry, withdrawn, repositoryUpdate: {version: '2.0.1', reviewRequired: false}}))
        ?.newerVersion,
    ).toBe('2.0.1');
  });

  it('drops control and bidi characters from the reason', () => {
    const view = withdrawnView(entry({...registry, withdrawn: {reason: 'Bad\u202E build\u0007', security: false}}));

    expect(view?.reason).toBe('Bad build');
  });
});
