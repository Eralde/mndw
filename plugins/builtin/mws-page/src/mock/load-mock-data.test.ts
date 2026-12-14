import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {type LoadSettings, assessNodeLoad} from '../domain/mws/airtime-load';
import type {MwsNode} from '../domain/mws/mws.types';
import {goodApi, makeMockService} from '../test-support/mws-data-test-support';

const DEFAULT_SETTINGS: LoadSettings = {threshold: 70, intervalMinutes: 3};

function collectNodes(roots: MwsNode[]): MwsNode[] {
  const nodes: MwsNode[] = [];
  const visit = (node: MwsNode): void => {
    nodes.push(node);
    node.children.forEach((link) => visit(link.node));
  };

  roots.forEach(visit);

  return nodes;
}

function loadSummary(node: MwsNode): Record<string, unknown> {
  const result = assessNodeLoad(node.liveTelemetry?.airtime, DEFAULT_SETTINGS);

  return {
    wifi24: result.wifi24.kind,
    wifi5: result.wifi5.kind,
    worst: result.worst.kind,
    highlighted: result.highlighted,
  };
}

describe('load mock data', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('gives every mock extender a live session with the load case it stands for', () => {
    const service = makeMockService(goodApi(), {mode: 'large', extenders: 8, clients: 0});

    service.start();

    const extenders = collectNodes(service.roots()).filter((node) => !node.isController);

    expect(extenders).toHaveLength(8);

    for (const node of extenders) {
      const airtime = node.liveTelemetry?.airtime;
      const uptime = airtime?.uptime ?? null;

      expect(node.mwsdStatus?.state, node.name).toBe('live');
      expect(airtime, node.name).toBeDefined();

      if ((airtime?.wifi24.seconds.length ?? 0) > 0 || (airtime?.wifi5.seconds.length ?? 0) > 0) {
        expect(uptime, node.name).not.toBeNull();
      }

      for (const band of [airtime?.wifi24, airtime?.wifi5]) {
        const newestSecond = band?.seconds[band.seconds.length - 1]?.start;

        if (newestSecond !== undefined && uptime !== null) {
          expect(newestSecond).toBeLessThan(uptime);
        }
      }
    }

    const cases = [
      ['Mock Extender A', {wifi24: 'data', wifi5: 'data', worst: 'data', highlighted: true}],
      ['Mock Extender B', {wifi24: 'data', wifi5: 'data', worst: 'data', highlighted: false}],
      ['Mock Extender C', {wifi24: 'too-little', wifi5: 'too-little', worst: 'too-little', highlighted: false}],
      ['Mock Extender D', {wifi24: 'no-data', wifi5: 'no-data', worst: 'no-data', highlighted: false}],
      ['Mock Extender E', {wifi24: 'data', wifi5: 'no-data', worst: 'data', highlighted: false}],
      ['Mock Extender F', {wifi24: 'no-data', wifi5: 'data', worst: 'data', highlighted: false}],
      ['Mock Extender G', {wifi24: 'data', wifi5: 'data', worst: 'data', highlighted: false}],
    ] as const;
    const byName = new Map(extenders.map((node) => [node.name, node]));

    for (const [name, expected] of cases) {
      const node = byName.get(name);

      if (node === undefined) {
        throw new Error(`mock extender ${name} is missing`);
      }

      expect(loadSummary(node)).toEqual(expected);
    }
  });
});
