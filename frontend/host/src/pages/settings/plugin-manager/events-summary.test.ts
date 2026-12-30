import {describe, expect, it} from 'vitest';

import type {PluginStagedEntry} from '../../../runtime/plugin-types.js';
import {
  type EventsLine,
  backendReceivesEvents,
  compareEvents,
  eventsLineText,
  summarizeEvents,
} from './events-summary.js';

const KEY_PREFIX = 'settings.plugin-manager.events-';

function lineId(line: EventsLine): string {
  return line.key === undefined ? line.topic ?? '' : line.key.slice(KEY_PREFIX.length);
}

function shown(capabilities: readonly string[]): {id: string; warn: boolean}[] {
  return summarizeEvents(capabilities).map((line) => ({id: lineId(line), warn: line.warn}));
}

const COMPARE_TOPICS = ['wan', 'net', 'auth', 'zigbee'] as const;
const COMPARE_ENTRIES = [
  ...COMPARE_TOPICS.map((topic) => `events:${topic}`),
  'events:*',
  ...COMPARE_TOPICS.flatMap((first, index) =>
    COMPARE_TOPICS.slice(index + 1).map((second) => `events:${first},${second}`)
  ),
];
const COMPARE_DECLARATIONS: readonly (readonly string[])[] = [
  [],
  ...COMPARE_ENTRIES.map((entry) => [entry]),
  ...COMPARE_ENTRIES.flatMap((first) => COMPARE_ENTRIES.map((second) => [first, second])),
];
const COMPARE_GROUPS = [
  {id: 'auth', topics: ['auth']},
  {id: 'network', topics: ['wan', 'net']},
];

function topicsOf(declaration: readonly string[]): Set<string> {
  const topics = new Set<string>();

  for (const capability of declaration) {
    for (const topic of capability.slice('events:'.length).split(',')) {
      topics.add(topic);
    }
  }

  return topics;
}

function groupOf(topic: string): string {
  const group = COMPARE_GROUPS.find((candidate) => candidate.topics.includes(topic));

  return group === undefined ? topic : group.id;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();

  return sortedLeft.length === sortedRight.length && sortedLeft.every((value, index) => value === sortedRight[index]);
}

describe('summarizeEvents table rows', () => {
  it.each(
    [
      [['events:*'], [{id: 'all', warn: true}]],
      [['events:auth'], [{id: 'auth', warn: true}]],
      [['events:wan'], [{id: 'network', warn: false}]],
      [['events:net'], [{id: 'network', warn: false}]],
      [['events:wifi'], [{id: 'wifi', warn: false}]],
      [['events:mws'], [{id: 'mws', warn: false}]],
      [['events:port'], [{id: 'port', warn: false}]],
      [['events:usb'], [{id: 'storage', warn: false}]],
      [['events:fs'], [{id: 'storage', warn: false}]],
      [['events:storage'], [{id: 'storage', warn: false}]],
      [['events:plugin'], [{id: 'plugin', warn: false}]],
      [['events:daemon'], [{id: 'plugin', warn: false}]],
      [['events:telemetry'], [{id: 'plugin', warn: false}]],
      [['events:firewall'], [{id: 'device', warn: false}]],
      [['events:clock'], [{id: 'device', warn: false}]],
      [['events:schedule'], [{id: 'device', warn: false}]],
      [['events:button'], [{id: 'device', warn: false}]],
      [['events:firmware'], [{id: 'firmware', warn: false}]],
    ] as const,
  )('summarizes %j as %j', (capabilities, lines) => {
    expect(shown(capabilities)).toEqual(lines);
  });
});

describe('summarizeEvents rules', () => {
  it('reads every entry and comma list, keeps one line per group, and puts warnings first in table order', () => {
    const lines = shown([
      'events:firmware,usb',
      'events:wifi,wan',
      'events:auth',
      'events:storage,mws',
      'events:net',
      'events:port',
      'events:daemon',
      'events:wifi',
    ]);

    expect(lines).toEqual([
      {id: 'auth', warn: true},
      {id: 'network', warn: false},
      {id: 'wifi', warn: false},
      {id: 'mws', warn: false},
      {id: 'port', warn: false},
      {id: 'storage', warn: false},
      {id: 'plugin', warn: false},
      {id: 'firmware', warn: false},
    ]);
  });

  it('shows the six hosted event roots as four approval lines with no warning', () => {
    expect(shown(['events:wan,mws,storage,plugin,daemon,net'])).toEqual([
      {id: 'network', warn: false},
      {id: 'mws', warn: false},
      {id: 'storage', warn: false},
      {id: 'plugin', warn: false},
    ]);
  });

  it('shows only the all-events line when * is declared with other topics', () => {
    expect(shown(['events:wan', 'events:*', 'events:auth'])).toEqual([{id: 'all', warn: true}]);
  });

  it('names an unknown topic as declared, after the known rows, once', () => {
    expect(shown(['events:wifi', 'events:zigbee', 'events:alpha,zigbee'])).toEqual([
      {id: 'wifi', warn: false},
      {id: 'zigbee', warn: false},
      {id: 'alpha', warn: false},
    ]);
  });

  it('returns no lines when no events capability is declared', () => {
    expect(shown(['exec:ping', 'persistent-rci-session:read'])).toEqual([]);
    expect(summarizeEvents([])).toEqual([]);
  });

  it('ignores entries that do not match the capability grammar', () => {
    expect(shown(['events:WAN', 'events:wifi'])).toEqual([{id: 'wifi', warn: false}]);
  });

  it('translates known rows and keeps unknown topic names', () => {
    const translate = (key: string): string => `translated:${key}`;
    const lines = summarizeEvents(['events:auth', 'events:zigbee']);

    expect(lines.map((line) => eventsLineText(line, translate))).toEqual([
      'translated:settings.plugin-manager.events-auth',
      'zigbee',
    ]);
  });
});

describe('backendReceivesEvents', () => {
  const entry = (
    kind: 'exec' | 'service',
    runtime?: 'native-standalone' | 'native-guest' | 'embedded-lua',
  ): Pick<PluginStagedEntry, 'backend' | 'review'> => ({
    backend: {...(runtime === undefined ? {} : {runtime}), routes: {}},
    review: {kind},
  });

  it.each(
    [
      ['a service with no runtime', entry('service'), true],
      ['a native standalone service', entry('service', 'native-standalone'), true],
      ['a hosted native service', entry('service', 'native-guest'), true],
      ['an embedded Lua service', entry('service', 'embedded-lua'), true],
      ['an exec backend', entry('exec'), false],
      ['no backend', {backend: {routes: {}}}, false],
    ] as const,
  )('applies the rule for %s', (_name, value, expected) => {
    expect(backendReceivesEvents(value)).toBe(expected);
  });
});

describe('compareEvents rule', () => {
  it('shows every new topic, no line for nothing new, and no group removed while still received', () => {
    const problems: string[] = [];

    for (const before of COMPARE_DECLARATIONS) {
      for (const after of COMPARE_DECLARATIONS) {
        const had = topicsOf(before);
        const has = topicsOf(after);
        const beforeStar = had.has('*');
        const afterStar = has.has('*');
        const result = compareEvents(before, after);
        const added = result.added.map(lineId);
        const removed = result.removed.map(lineId);
        const newTopics = beforeStar ? [] : [...has].filter((topic) => !had.has(topic));
        const expectedAdded = newTopics.includes('*')
          ? ['all']
          : [...new Set(newTopics.map(groupOf))];
        const expectedRemoved = afterStar
          ? []
          : beforeStar
          ? ['all']
          : [
            ...COMPARE_GROUPS.filter((group) =>
              group.topics.some((topic) => had.has(topic)) && !group.topics.some((topic) => has.has(topic))
            ).map((group) => group.id),
            ...[...had].filter((topic) =>
              !COMPARE_GROUPS.some((group) => group.topics.includes(topic)) && !has.has(topic)
            ),
          ];
        const label = `${before.join(' + ') || 'none'} -> ${after.join(' + ') || 'none'}`;

        if (!sameIds(added, expectedAdded)) {
          problems.push(`${label}: added ${added.join(', ')} != ${expectedAdded.join(', ')}`);
        }

        if (!sameIds(removed, expectedRemoved)) {
          problems.push(`${label}: removed ${removed.join(', ')} != ${expectedRemoved.join(', ')}`);
        }
      }
    }

    expect(problems.slice(0, 10)).toEqual([]);
  });
});
