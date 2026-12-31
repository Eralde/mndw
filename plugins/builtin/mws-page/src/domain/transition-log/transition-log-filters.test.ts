import {describe, expect, it, vi} from 'vitest';
import {
  ALL_TRANSITION_EVENT_TYPES,
  countActiveTransitionLogFilters,
  currentTransitionLogFilters,
  filterTransitionLog,
} from './transition-log-filters';
import type {TransitionLogEntry} from './transition-log.types';

const entries: TransitionLogEntry[] = [
  {timestamp: 300, client: 'Laptop', from: 'A', to: 'B', band: null, segment: null, eventType: 'transition', id: '3'},
  {timestamp: 200, client: 'Phone', from: null, to: 'A', band: '2.4', segment: null, eventType: 'connected', id: '2'},
  {timestamp: 100, client: 'Laptop', from: 'B', to: null, band: null, segment: null, eventType: 'left', id: '1'},
];

describe('transition log filters', () => {
  it('applies event, text, and Current filters with AND semantics', () => {
    const result = filterTransitionLog(
      entries,
      {
        eventTypes: ['transition'],
        client: 'lap',
        source: 'a',
        target: 'b',
        currentSince: 250,
      },
    );

    expect(result).toEqual([entries[0]]);
  });

  it('shows nothing when every event type is off', () => {
    const result = filterTransitionLog(entries, {...currentTransitionLogFilters(0), eventTypes: []});

    expect(result).toEqual([]);
  });

  it('uses a captured Current baseline, not a rolling window', () => {
    vi.spyOn(Date, 'now').mockReturnValue(250);

    const filters = currentTransitionLogFilters(Date.now());

    expect(filters.currentSince).toBe(250);
    expect(filterTransitionLog(entries, filters).map((entry) => entry.id)).toEqual(['3']);
    vi.restoreAllMocks();
  });

  it.each(
    [
      ['no filter', {}, 0],
      ['a text field', {client: 'lap'}, 1],
      ['a text field of spaces', {client: '   '}, 0],
      ['Current', {currentSince: 5}, 1],
      ['some event types off', {eventTypes: ['left', 'connected']}, 1],
      ['every event type off, still one filter', {eventTypes: []}, 1],
      ['three text fields', {client: 'a', source: 'b', target: 'c'}, 3],
      ['everything', {client: 'a', source: 'b', target: 'c', currentSince: 5, eventTypes: ['left']}, 5],
    ] as const,
  )('counts the active filters: %s', (_name, change, expected) => {
    const none = {
      eventTypes: ALL_TRANSITION_EVENT_TYPES,
      client: '',
      source: '',
      target: '',
      currentSince: null,
    };

    expect(countActiveTransitionLogFilters({...none, ...change})).toBe(expected);
  });
});
