import {describe, expect, it} from 'vitest';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {controllerTokenIssue, deriveRowStatus} from './plugin-row-model.js';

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
  it.each(
    [
      ['disabled', entry({enabled: false, ...service, runtime: runtime('failed')}), 'disabled', 'disabled'],
      ['a plugin without a backend', entry(), 'running', 'running'],
      ['a ready backend', entry({...service, runtime: runtime('ready')}), 'running', 'running'],
      ['an idle exec plugin (stopped is normal)', entry({...exec, runtime: runtime('stopped')}), 'enabled', 'running'],
      ['a starting backend', entry({...service, runtime: runtime('starting')}), 'starting', 'warning'],
      [
        'a backend waiting for a slot',
        entry({...service, runtime: runtime('capacity_blocked')}),
        'capacity',
        'warning',
      ],
      ['a restarting backend', entry({...service, runtime: runtime('backoff')}), 'restarting', 'warning'],
      [
        'an incompatible backend',
        entry({...service, runtime: runtime('stopped', {compatible: false})}),
        'incompatible',
        'warning',
      ],
      ['a failed backend', entry({...service, runtime: runtime('failed')}), 'error', 'failed'],
      ['a service stopped with no blockers', entry({...service, runtime: runtime('stopped')}), 'stopped', 'warning'],
    ] as const,
  )('%s', (_name, item, kind, tone) => {
    expect(deriveRowStatus(item, [], noFailure)).toMatchObject({kind, tone});
  });

  it('shows activation blockers as waiting whatever the runtime state says', () => {
    for (const state of ['stopped', 'ready', 'starting', 'backoff', 'capacity_blocked'] as const) {
      expect(deriveRowStatus(entry({...service, runtime: runtime(state)}), noGrant, noFailure)).toMatchObject({
        kind: 'waiting',
        tone: 'warning',
      });
    }
  });

  it('puts an error above everything but disabled', () => {
    const failed = entry({...service, runtime: runtime('stopped')});

    expect(deriveRowStatus(failed, noGrant, {showLoadFailure: true, loadFailureReason: 'did not load'})).toEqual({
      kind: 'error',
      tone: 'failed',
      reason: 'did not load',
    });
    expect(deriveRowStatus(entry({...service, runtime: runtime('failed', {lastError: ' exit 1 \n'})}), [], noFailure))
      .toEqual({kind: 'error', tone: 'failed', reason: 'exit 1'});
    expect(deriveRowStatus(entry({enabled: false}), noGrant, {showLoadFailure: true, loadFailureReason: 'x'}).kind)
      .toBe('disabled');
  });

  it('ignores blockers on a disabled plugin', () => {
    expect(deriveRowStatus(entry({enabled: false}), noGrant, noFailure)).toMatchObject({kind: 'disabled'});
  });
});

describe('deriveRowStatus with a controller token problem', () => {
  const declares = {capabilities: ['persistent-rci-session:write']} as Partial<PluginListEntry>;

  it.each(['ready', 'stopped', 'starting', 'backoff'] as const)(
    'a %s service that uses persistent RCI waits on a rejected token',
    (state) => {
      const item = entry({...service, ...declares, runtime: runtime(state)});

      expect(deriveRowStatus(item, [], {...noFailure, tokenIssue: 'rejected'})).toEqual({
        kind: 'waiting',
        tone: 'warning',
      });
    },
  );

  it('ranks an error above the token problem', () => {
    const item = entry({...service, ...declares, runtime: runtime('failed')});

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
    const stopped = entry({...service, runtime: runtime('stopped')});

    expect(deriveRowStatus(stopped, [], {...noFailure, restarting: true})).toEqual({kind: 'starting', tone: 'warning'});
    expect(deriveRowStatus(stopped, [], {...noFailure, restarting: false}).kind).toBe('stopped');
  });

  it('does not hide a failure or a blocker', () => {
    const failed = entry({...service, runtime: runtime('failed')});
    const stopped = entry({...service, runtime: runtime('stopped')});

    expect(deriveRowStatus(failed, [], {...noFailure, restarting: true}).kind).toBe('error');
    expect(deriveRowStatus(stopped, noGrant, {...noFailure, restarting: true}).kind).toBe('waiting');
  });
});
