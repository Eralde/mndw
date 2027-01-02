import {describe, expect, it} from 'vitest';
import {testClient, testNode} from '../../test-support/entry-card-test-support';
import {nameTransitionLogEntry, sameTransitionLogNames, transitionLogNames} from './transition-log-names';
import type {TransitionLogEntry} from './transition-log.types';

const controller = testNode('aa:00:00:00:00:01', 'Main', {isController: true});
const extender = testNode('aa:00:00:00:00:02', 'Hall', {clients: [testClient('cc:00:00:00:00:01', 'Laptop')]});
const tree = [{...controller, children: [{type: 'wireless' as const, node: extender}]}];

function entry(overrides: Partial<TransitionLogEntry>): TransitionLogEntry {
  return {
    timestamp: 1,
    client: 'cc:00:00:00:00:01',
    from: null,
    to: null,
    band: null,
    segment: null,
    eventType: 'connected',
    id: '1',
    ...overrides,
  };
}

describe('transitionLogNames', () => {
  it('names the controller by every address of its access points, and the others by their own address', () => {
    const names = transitionLogNames(tree, ['AA:00:00:00:01:05', 'aa:00:00:00:01:06']);

    expect(nameTransitionLogEntry(entry({from: 'aa:00:00:00:01:05', to: 'aa:00:00:00:01:06'}), names))
      .toMatchObject({client: 'Laptop', from: 'Main', to: 'Main'});
    expect(nameTransitionLogEntry(entry({to: 'aa:00:00:00:00:02'}), names)).toMatchObject({to: 'Hall'});
  });

  it('ignores the case of an address on either side', () => {
    const names = transitionLogNames(tree, ['AA:00:00:00:01:05']);

    expect(nameTransitionLogEntry(entry({client: 'CC:00:00:00:00:01', to: 'aa:00:00:00:01:05'}), names))
      .toMatchObject({client: 'Laptop', to: 'Main'});
    expect(nameTransitionLogEntry(entry({to: 'AA:00:00:00:00:02'}), names)).toMatchObject({to: 'Hall'});
  });

  it('keeps an address that has no name, and one whose node has an empty name', () => {
    const names = transitionLogNames([testNode('aa:00:00:00:00:03', ' ')], []);

    expect(nameTransitionLogEntry(entry({from: 'aa:00:00:00:00:03', to: 'aa:00:00:00:09:09'}), names))
      .toMatchObject({from: 'aa:00:00:00:00:03', to: 'aa:00:00:00:09:09'});
  });

  it('leaves the access points alone when no node is the controller', () => {
    expect(transitionLogNames([extender], ['aa:00:00:00:01:05']).has('aa:00:00:00:01:05')).toBe(false);
  });
});

describe('transitionLogNames, clients that are not online', () => {
  it('names them, and the online client wins when an address is in both lists', () => {
    const offline = [testClient('cc:00:00:00:00:09', 'Tablet'), testClient('cc:00:00:00:00:01', 'Old name')];
    const names = transitionLogNames(tree, [], offline);

    expect(nameTransitionLogEntry(entry({client: 'cc:00:00:00:00:09'}), names)).toMatchObject({client: 'Tablet'});
    expect(nameTransitionLogEntry(entry({}), names)).toMatchObject({client: 'Laptop'});
  });
});

describe('sameTransitionLogNames', () => {
  it('sees a renamed node and a node that appeared', () => {
    const before = transitionLogNames(tree, []);

    expect(sameTransitionLogNames(before, transitionLogNames(tree, []))).toBe(true);
    expect(sameTransitionLogNames(before, transitionLogNames([{...controller, name: 'Office'}], []))).toBe(false);
    expect(sameTransitionLogNames(before, transitionLogNames([controller], []))).toBe(false);
  });
});
