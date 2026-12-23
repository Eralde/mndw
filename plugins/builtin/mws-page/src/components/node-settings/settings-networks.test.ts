import {describe, expect, it} from 'vitest';
import {loadFixture} from '../../fixtures/load';
import {buildSettingsNetworks, parseScheduledNetworkIds, settingsBands} from './settings-networks';

const refused = {status: [{status: 'error', code: '1', ident: 'Core::Command', message: 'no such command'}]};

describe('buildSettingsNetworks', () => {
  it('names each network by its SSID, else its id, and gives the status the chip shows', () => {
    const result = buildSettingsNetworks(
      {...loadFixture<object>('show-sc-mws-wlan.json'), NoName__: {enable: true}},
      {DEFAULT__: {'disabled-by-schedule': true}, Guest__: {'disabled-by-schedule': true}},
    );

    expect(result).toEqual({
      state: 'ready',
      networks: [
        {id: 'DEFAULT__', name: 'Home', status: 'schedule'},
        // Off by its own switch wins over the schedule.
        {id: 'Guest__', name: 'Guest', status: 'off'},
        {id: 'Office__', name: 'Office', status: 'active'},
        {id: 'Open__', name: 'Open', status: 'active'},
        {id: 'NoName__', name: 'NoName__', status: 'active'},
      ],
    });
  });

  it('keeps no key value or key field name in what it returns', () => {
    const serialized = JSON.stringify(buildSettingsNetworks(loadFixture('show-sc-mws-wlan.json'), {}));

    expect(serialized).not.toMatch(/fake-|psk|iapp|secret/);
  });

  it('is an empty ready list for no networks', () => {
    expect(buildSettingsNetworks({}, {})).toEqual({state: 'ready', networks: []});
  });

  it('is an error for a refused, missing or malformed networks read, without any part of the answer', () => {
    expect(buildSettingsNetworks(refused, {})).toEqual({state: 'error', networks: []});
    expect(buildSettingsNetworks(undefined, {})).toEqual({state: 'error', networks: []});
    expect(buildSettingsNetworks({DEFAULT__: 'fake-psk-value-0001'}, {})).toEqual({state: 'error', networks: []});
  });

  it('does not fail on a refused schedule read: no network is then off by schedule', () => {
    const result = buildSettingsNetworks({DEFAULT__: {enable: true}}, refused);

    expect(result.networks.map((network) => network.status)).toEqual(['active']);
  });
});

describe('parseScheduledNetworkIds', () => {
  it('reads a map keyed by id and a list of entries with an id', () => {
    expect([
      ...parseScheduledNetworkIds({A: {'disabled-by-schedule': true}, B: {'disabled-by-schedule': false}, C: {}}),
    ])
      .toEqual(['A']);
    expect([...parseScheduledNetworkIds([{'id': 'A', 'disabled-by-schedule': true}, {wlan: 'B'}, 'junk'])])
      .toEqual(['A']);
  });

  it('knows no schedule for another shape', () => {
    expect(parseScheduledNetworkIds(null).size).toBe(0);
    expect(parseScheduledNetworkIds('A').size).toBe(0);
  });
});

describe('settingsBands', () => {
  it('keeps the known band indexes in order and drops the rest', () => {
    expect(settingsBands(['1', '0', '2'])).toEqual(['0', '1']);
    expect(settingsBands(['5'])).toEqual([]);
    expect(settingsBands([])).toEqual([]);
  });
});
