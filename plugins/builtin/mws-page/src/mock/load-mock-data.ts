import type {AirtimeLoadHistory, BandLoadHistory, LoadPoint} from '../domain/mws/airtime-load';
import type {MwsLiveTelemetry, MwsNode, MwsUtilSeries} from '../domain/mws/mws.types';
import {MAX_MOCK_EXTENDERS} from './mock-options';
import {extenderMac} from './large-mock-data';

const SECONDS_STEP = 3;
const MINUTE_STEP = 60;
const BUCKETS = 64;
const SPIKE_SECONDS = 12;
const EMPTY_SERIES: MwsUtilSeries = {times: [], values: []};

function samplePoints(count: number, step: number, end: number, load: (start: number) => number): LoadPoint[] {
  const first = end - (count - 1) * step;

  return Array.from(
    {length: count},
    (_value, index) => {
      const start = first + index * step;

      return {start, load: load(start)};
    },
  );
}

function band(uptime: number, load: (start: number) => number): BandLoadHistory {
  return {
    seconds: samplePoints(BUCKETS, SECONDS_STEP, uptime - 1, load),
    minutes: samplePoints(BUCKETS, MINUTE_STEP, uptime - (uptime % MINUTE_STEP), load),
  };
}

function bootBand(uptime: number, load: number): BandLoadHistory {
  const count = Math.floor(uptime / SECONDS_STEP);

  return {
    seconds: samplePoints(count, SECONDS_STEP, (count - 1) * SECONDS_STEP, () => load),
    minutes: [{start: 0, load}],
  };
}

function emptyBand(): BandLoadHistory {
  return {seconds: [], minutes: []};
}

function sustainedLoad(): AirtimeLoadHistory {
  const uptime = 5417;

  return {uptime, wifi24: band(uptime, () => 86), wifi5: band(uptime, () => 78)};
}

function shortSpike(): AirtimeLoadHistory {
  const uptime = 4213;
  const spikeFrom = uptime - SPIKE_SECONDS;

  return {
    uptime,
    wifi24: band(uptime, (start) => start >= spikeFrom ? 96 : 18),
    wifi5: band(uptime, (start) => start >= spikeFrom ? 90 : 12),
  };
}

function afterReboot(): AirtimeLoadHistory {
  const uptime = 45;

  return {uptime, wifi24: bootBand(uptime, 34), wifi5: bootBand(uptime, 52)};
}

function noLoadData(): AirtimeLoadHistory {
  return {uptime: null, wifi24: emptyBand(), wifi5: emptyBand()};
}

function ordinary24(): AirtimeLoadHistory {
  const uptime = 7211;

  return {uptime, wifi24: band(uptime, (start) => 10 + (start % 7)), wifi5: emptyBand()};
}

function ordinary5(): AirtimeLoadHistory {
  const uptime = 7211;

  return {uptime, wifi24: emptyBand(), wifi5: band(uptime, (start) => 14 + (start % 5))};
}

function ordinaryMixed(): AirtimeLoadHistory {
  const uptime = 7211;

  return {uptime, wifi24: band(uptime, (start) => 10 + (start % 7)), wifi5: band(uptime, (start) => 14 + (start % 5))};
}

const LOAD_CASES: readonly (() => AirtimeLoadHistory)[] = [
  sustainedLoad,
  shortSpike,
  afterReboot,
  noLoadData,
  ordinary24,
  ordinary5,
  ordinaryMixed,
];

function utilSeries(points: readonly LoadPoint[], sampledAt: number): MwsUtilSeries {
  const anchor = points[points.length - 1]?.start;

  if (anchor === undefined) {
    return EMPTY_SERIES;
  }

  return {
    times: points.map((point) => sampledAt + (point.start - anchor) * 1000),
    values: points.map((point) => point.load),
  };
}

function liveTelemetry(airtime: AirtimeLoadHistory, sampledAt: number): MwsLiveTelemetry {
  return {
    sampledAt,
    cpu: EMPTY_SERIES,
    memory: EMPTY_SERIES,
    wifi24: utilSeries(airtime.wifi24.seconds, sampledAt),
    wifi5: utilSeries(airtime.wifi5.seconds, sampledAt),
    airtime,
  };
}

function decorateNode(
  node: MwsNode,
  parent: MwsNode | null,
  type: 'wired' | 'wireless' | null,
  histories: ReadonlyMap<string, AirtimeLoadHistory>,
  sampledAt: number,
): MwsNode {
  const next: MwsNode = {
    ...node,
    parent: parent === null || type === null ? null : {type, node: parent},
    children: [],
  };
  const airtime = node.isController ? undefined : histories.get(node.mac);

  if (airtime !== undefined) {
    next.mwsdStatus = {state: 'live', lastTelemetryAt: sampledAt};
    next.liveTelemetry = liveTelemetry(airtime, sampledAt);
  }

  next.children = node.children.map((link) => {
    return {type: link.type, node: decorateNode(link.node, next, link.type, histories, sampledAt)};
  });

  return next;
}

/**
 * Gives the mock extenders live persistent sessions so the map shows one node
 * per load case it renders differently when the load switch is on: sustained
 * load, a short spike, a node just after a reboot, a node without data, and
 * ordinary 2.4 GHz and 5 GHz nodes.
 */
export function applyLoadMockNodes(roots: MwsNode[]): MwsNode[] {
  const sampledAt = Date.now();
  const histories = new Map<string, AirtimeLoadHistory>();

  for (let index = 0; index < MAX_MOCK_EXTENDERS; index += 1) {
    const createHistory = LOAD_CASES[index] ?? ordinaryMixed;

    histories.set(extenderMac(index), createHistory());
  }

  return roots.map((root) => decorateNode(root, null, null, histories, sampledAt));
}
