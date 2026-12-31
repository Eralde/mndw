import {describe, expect, it} from 'vitest';
import {newestTransitionLogFirst, sortTransitionLog} from './transition-log-order';
import type {TransitionLogEntry} from './transition-log.types';

function entry(id: string, overrides: Partial<TransitionLogEntry>): TransitionLogEntry {
  return {timestamp: 0, client: 'x', from: null, to: null, band: null, segment: null, eventType: 'transition', id,
    ...overrides};
}

const ids = (entries: readonly TransitionLogEntry[]): string[] => entries.map((item) => item.id);

describe('transition log order', () => {
  it('puts the newest event first and breaks a tie by id', () => {
    const result = newestTransitionLogFirst([
      entry('b', {timestamp: 100}),
      entry('c', {timestamp: 300}),
      entry('a', {timestamp: 100}),
    ]);

    expect(ids(result)).toEqual(['c', 'a', 'b']);
  });

  it('sorts times as numbers, not as the text a locale prints', () => {
    const rows = [entry('1', {timestamp: 9}), entry('2', {timestamp: 10}), entry('3', {timestamp: 100})];

    expect(ids(sortTransitionLog(rows, {columnId: 'timestamp', direction: 'asc'}))).toEqual(['1', '2', '3']);
    expect(ids(sortTransitionLog(rows, {columnId: 'timestamp', direction: 'desc'}))).toEqual(['3', '2', '1']);
  });

  it('sorts text without regard to case and keeps the incoming order for equal values', () => {
    const rows = [
      entry('1', {client: 'bravo'}),
      entry('2', {client: 'Alpha'}),
      entry('3', {client: 'ALPHA'}),
    ];

    expect(ids(sortTransitionLog(rows, {columnId: 'client', direction: 'asc'}))).toEqual(['2', '3', '1']);
    expect(ids(sortTransitionLog(rows, {columnId: 'client', direction: 'desc'}))).toEqual(['1', '2', '3']);
  });

  it('puts an empty cell last in both directions', () => {
    const rows = [entry('1', {from: null}), entry('2', {from: 'B'}), entry('3', {from: 'A'})];

    expect(ids(sortTransitionLog(rows, {columnId: 'from', direction: 'asc'}))).toEqual(['3', '2', '1']);
    expect(ids(sortTransitionLog(rows, {columnId: 'from', direction: 'desc'}))).toEqual(['2', '3', '1']);
  });

  it('keeps the incoming order without a sort or for a column it cannot sort by', () => {
    const rows = [entry('2', {timestamp: 1}), entry('1', {timestamp: 2})];

    expect(ids(sortTransitionLog(rows, null))).toEqual(['2', '1']);
    expect(ids(sortTransitionLog(rows, {columnId: 'eventType', direction: 'asc'}))).toEqual(['2', '1']);
  });
});
