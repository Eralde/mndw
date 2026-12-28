import {EVENT_CAPABILITY_PATTERN} from '@mndw/sdk';

import type {PluginStagedEntry} from '../../../runtime/plugin-types.js';

export interface EventsLine {
  // The message key of a known group, or the declared name of a topic this host does not know.
  key?: string;
  topic?: string;
  warn: boolean;
}

const EVENTS_PREFIX = 'events:';
const ALL_EVENTS: EventsLine = {key: 'settings.plugin-manager.events-all', warn: true};

// In the order the dialog shows them, warnings first.
const GROUPS: readonly (EventsLine & {topics: readonly string[]})[] = [
  {
    key: 'settings.plugin-manager.events-auth',
    warn: true,
    topics: ['auth'],
  },
  {
    key: 'settings.plugin-manager.events-network',
    warn: false,
    topics: ['wan', 'net'],
  },
  {
    key: 'settings.plugin-manager.events-wifi',
    warn: false,
    topics: ['wifi'],
  },
  {
    key: 'settings.plugin-manager.events-mws',
    warn: false,
    topics: ['mws'],
  },
  {
    key: 'settings.plugin-manager.events-port',
    warn: false,
    topics: ['port'],
  },
  {
    key: 'settings.plugin-manager.events-storage',
    warn: false,
    topics: ['usb', 'fs', 'storage'],
  },
  {
    key: 'settings.plugin-manager.events-plugin',
    warn: false,
    topics: ['plugin', 'daemon', 'telemetry'],
  },
  {
    key: 'settings.plugin-manager.events-device',
    warn: false,
    topics: ['firewall', 'clock', 'schedule', 'button', 'firmware'],
  },
];

export const isEventsCapability = (capability: string): boolean => EVENT_CAPABILITY_PATTERN.test(capability);

/** mndwd opens the event socket only for a service that runs as its own program, not inside the plugin host. */
export const backendReceivesEvents = (entry: Pick<PluginStagedEntry, 'backend' | 'review'>): boolean =>
  entry.review?.kind === 'service' && (entry.backend.runtime ?? 'native-standalone') === 'native-standalone';

const declaredTopics = (capabilities: readonly string[]): Set<string> =>
  new Set(capabilities.filter(isEventsCapability).flatMap((entry) => entry.slice(EVENTS_PREFIX.length).split(',')));

const topicLines = (topics: ReadonlySet<string>): EventsLine[] => {
  if (topics.has('*')) {
    return [ALL_EVENTS];
  }

  const known = new Set(GROUPS.flatMap((group) => group.topics));

  return [
    ...GROUPS.filter((group) => group.topics.some((topic) => topics.has(topic))),
    ...[...topics].filter((topic) => !known.has(topic)).map((topic) => ({topic, warn: false})),
  ];
};

/** One line per group of events the capabilities name. */
export const summarizeEvents = (capabilities: readonly string[]): EventsLine[] =>
  topicLines(declaredTopics(capabilities));

/** What an update adds: any new topic shows its group. What it removes: only a group with no topic left. */
export function compareEvents(
  before: readonly string[],
  after: readonly string[],
): {added: EventsLine[]; removed: EventsLine[]} {
  const had = declaredTopics(before);
  const has = declaredTopics(after);
  const kept = new Set(topicLines(has).map((line) => line.key ?? line.topic));

  return {
    added: had.has('*') ? [] : topicLines(new Set([...has].filter((topic) => !had.has(topic)))),
    removed: has.has('*') ? [] : topicLines(had).filter((line) => !kept.has(line.key ?? line.topic)),
  };
}

export const eventsLineText = (line: EventsLine, translate: (key: string) => string): string =>
  line.key === undefined ? line.topic ?? '' : translate(line.key);
