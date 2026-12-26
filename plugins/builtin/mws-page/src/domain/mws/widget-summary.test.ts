import {describe, expect, it} from 'vitest';
import {normalizeDeviceHosts, normalizeMembers} from '../../api/normalize';
import {loadFixture} from '../../fixtures/load';
import {summarizeMwsWidget} from './widget-summary';

describe('summarizeMwsWidget', () => {
  it('counts the online controller with online nodes and includes it in the total', () => {
    const members = normalizeMembers(loadFixture('show-mws-member.json'));
    const clients = normalizeDeviceHosts(loadFixture('show-device-list.json'));
    const offlineMember = {...members[1], backhaul: null};
    const summary = summarizeMwsWidget([members[0], offlineMember], clients);

    expect(summary).toEqual({
      kind: 'ready',
      summary: {online: 2, total: 3, clients: 1, offline: 1, updates: 1},
    });
  });

  it('returns an empty state when the normalized member list has no extenders', () => {
    const clients = normalizeDeviceHosts(loadFixture('show-device-list.json'));

    expect(summarizeMwsWidget([], clients)).toEqual({kind: 'empty'});
  });

  it('counts a repeated member MAC once, matching the page map', () => {
    const members = normalizeMembers(loadFixture('show-mws-member.json'));

    expect(summarizeMwsWidget([...members, members[0]], []).kind).toBe('ready');
    expect(summarizeMwsWidget([...members, members[0]], [])).toMatchObject({
      summary: {online: 3, total: 3},
    });
  });
});
