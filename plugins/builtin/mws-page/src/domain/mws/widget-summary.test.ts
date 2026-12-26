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
      summary: {
        online: 2,
        total: 3,
        clients: 1,
        offline: 1,
        updates: 1,
        nodes: [
          {
            id: 'controller',
            name: null,
            online: true,
            clients: 1,
            cpuPercent: null,
            memoryPercent: null,
          },
          {
            id: '02:7d:4a:91:c3:21',
            name: 'Mesh Extender A',
            online: true,
            clients: 0,
            cpuPercent: 1,
            memoryPercent: 171412 / 262144 * 100,
          },
          {
            id: '02:7d:4a:91:c3:32',
            name: 'Mesh Extender B',
            online: false,
            clients: 0,
            cpuPercent: 0,
            memoryPercent: 315624 / 524288 * 100,
          },
        ],
      },
    });
  });

  it('assigns fixture clients by unique member cid and keeps offline nodes in the list', () => {
    const members = normalizeMembers(loadFixture('show-mws-member.json'));
    const clients = normalizeDeviceHosts(loadFixture('show-device-list-connections.json'));
    const cabledClient = clients.find((client) => client.name === 'Hero 4G+');
    const cabledCid = cabledClient?.mwsCid;

    expect(cabledClient).toMatchObject({connection: 'wired', port: '0'});

    if (cabledCid === undefined || cabledCid === null) {
      throw new Error('the connection fixture needs a cabled client with an MWS cid');
    }

    const [activeMember, offlineMember] = members;

    if (activeMember === undefined || offlineMember === undefined) {
      throw new Error('the member fixture needs two extenders');
    }

    const result = summarizeMwsWidget(
      [
        {...activeMember, cid: cabledCid},
        {...offlineMember, backhaul: null},
      ],
      clients,
      'Router',
    );

    if (result.kind !== 'ready') {
      throw new Error('the member fixture should produce a summary');
    }

    expect(result.summary.clients).toBe(clients.length);
    expect(result.summary.nodes.map(({name, online, clients: clientCount}) => ({name, online, clients: clientCount})))
      .toEqual([
        {name: 'Router', online: true, clients: 4},
        {name: 'Mesh Extender A', online: true, clients: 3},
        {name: 'Mesh Extender B', online: false, clients: 0},
      ]);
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
