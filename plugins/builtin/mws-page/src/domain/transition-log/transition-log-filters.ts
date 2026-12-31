import type {TransitionEventType, TransitionLogEntry} from './transition-log.types';

export interface TransitionLogFilters {
  eventTypes: readonly TransitionEventType[];
  client: string;
  source: string;
  target: string;
  currentSince: number | null;
}

export const ALL_TRANSITION_EVENT_TYPES: readonly TransitionEventType[] = [
  'connected',
  'left',
  'transition',
  'pmk-cache',
  'fast-transition',
];

function includesText(value: string | null, query: string): boolean {
  return query.trim() === '' || (value ?? '').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

export function filterTransitionLog(
  entries: readonly TransitionLogEntry[],
  filters: TransitionLogFilters,
): TransitionLogEntry[] {
  return entries
    .filter((entry) => filters.eventTypes.includes(entry.eventType))
    .filter((entry) => filters.currentSince === null || entry.timestamp >= filters.currentSince)
    .filter((entry) => includesText(entry.client, filters.client))
    .filter((entry) => includesText(entry.from, filters.source))
    .filter((entry) => includesText(entry.to, filters.target));
}

/** How many filters narrow the log: each text field, the time choice, and the event types taken together. */
export function countActiveTransitionLogFilters(filters: TransitionLogFilters): number {
  const textFilters = [filters.client, filters.source, filters.target].filter((value) => value.trim() !== '');
  const typesNarrowed = ALL_TRANSITION_EVENT_TYPES.some((type) => !filters.eventTypes.includes(type));

  return textFilters.length + (filters.currentSince === null ? 0 : 1) + (typesNarrowed ? 1 : 0);
}

export function currentTransitionLogFilters(now: number): TransitionLogFilters {
  return {eventTypes: [...ALL_TRANSITION_EVENT_TYPES], client: '', source: '', target: '', currentSince: now};
}
