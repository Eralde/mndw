import {expect, it} from 'vitest';
import hotspotReply from '../fixtures/show-ip-hotspot.KN-4310.sanitized.json';
import {parseHotspotDevices} from './hotspot.js';

it('maps active wired and Mesh hotspot entries by physical port label', () => {
  expect(parseHotspotDevices({
    host: [
      {active: true, port: '2', name: 'Work laptop', hostname: 'work', mac: 'aa'},
      {active: true, mws: {port: '2'}, hostname: 'Mesh-6', mac: 'bb'},
      {active: true, port: '3', mac: 'cc'},
      {active: false, port: '2', name: 'offline'},
      {port: '2', name: 'not active'},
    ],
  })).toEqual({2: ['Work laptop', 'Mesh-6'], 3: ['cc']});
});

it('maps active wired and Mesh hosts from the sanitized router hotspot sample', () => {
  expect(parseHotspotDevices(hotspotReply)).toEqual({2: ['Work laptop', 'Buddy-6']});
});

it('ignores malformed hotspot data', () => {
  expect(parseHotspotDevices({host: 'bad'})).toEqual({});
});
