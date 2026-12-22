import {describe, expect, it} from 'vitest';
import {
  CONNECTIONS_KEY,
  DEFAULT_SETTINGS,
  DEFAULT_VIEW,
  MAX_CONNECTION_ENTRIES,
  NO_VIEWS,
  SETTINGS_KEY,
  parseSettings,
  parseStoredViews,
  parseViews,
  viewOf,
  withChart,
  withDetails,
} from './settings.js';

describe('connection views', () => {
  it('stores the views of the connections under one instance key', () => {
    expect(CONNECTIONS_KEY).toBe('connections');
  });

  it('shows the chart and hides the details of a connection without an entry', () => {
    expect(viewOf(NO_VIEWS, 'GigabitEthernet1')).toEqual({chart: true, details: false});
    expect(viewOf({a: {chart: false, details: true}}, 'b')).toBe(DEFAULT_VIEW);
  });

  it('parses the stored shape', () => {
    const stored = {
      'WifiMaster0/WifiStation0': {chart: false, details: true},
      'GigabitEthernet1': {chart: true, details: false},
    };

    expect(parseViews(stored)).toEqual(stored);
    expect(parseStoredViews(JSON.stringify(stored))).toEqual(stored);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['an array', []],
    ['a string', 'x'],
    ['an entry that is not an object', {a: true}],
    ['an entry that is null', {a: null}],
    ['an entry that is an array', {a: []}],
    ['a chart that is not a boolean', {a: {chart: 'yes', details: false}}],
    ['a missing details flag', {a: {chart: true}}],
    ['one bad entry among good ones', {a: {chart: true, details: false}, b: {chart: 1, details: false}}],
  ])('gives no entries for %s', (_label, value) => {
    expect(parseViews(value)).toEqual({});
  });

  it('gives no entries for more entries than the limit', () => {
    const many = Object.fromEntries(
      Array.from(
        {length: MAX_CONNECTION_ENTRIES + 1},
        (_unused, index) => [`i${index}`, {chart: true, details: false}],
      ),
    );

    expect(parseViews(many)).toEqual({});
  });

  it('gives no entries for a text that is missing or not JSON', () => {
    expect(parseStoredViews(null)).toEqual({});
    expect(parseStoredViews('{')).toEqual({});
  });

  it('changes the chart flag of one connection and keeps its details flag and the other entries', () => {
    const views = {a: {chart: true, details: true}, b: {chart: true, details: false}};

    expect(withChart(views, 'a', false)).toEqual({a: {chart: false, details: true}, b: {chart: true, details: false}});
    expect(withChart(views, 'c', false)).toEqual({...views, c: {chart: false, details: false}});
    expect(views.a.chart).toBe(true);
  });

  it('changes the details flag of one connection and keeps its chart flag and the other entries', () => {
    const views = {a: {chart: false, details: false}, b: {chart: true, details: true}};

    expect(withDetails(views, 'a', true)).toEqual({a: {chart: false, details: true}, b: {chart: true, details: true}});
    expect(withDetails(views, 'c', true)).toEqual({...views, c: {chart: true, details: true}});
    expect(views.a.details).toBe(false);
  });

  it('does not add a connection beyond the limit, so the stored value stays readable', () => {
    const full = Object.fromEntries(
      Array.from({length: MAX_CONNECTION_ENTRIES}, (_unused, index) => [`i${index}`, {chart: true, details: false}]),
    );

    expect(withChart(full, 'new', false)).toBe(full);
    expect(withChart(full, 'i0', false).i0).toEqual({chart: false, details: false});
    expect(parseViews(withChart(full, 'i0', false))).not.toEqual({});
    expect(withDetails(full, 'new', true)).toBe(full);
  });
});

describe('widget settings', () => {
  it('defaults to one details column, matching the existing card layout', () => {
    expect(SETTINGS_KEY).toBe('details-settings');
    expect(DEFAULT_SETTINGS).toEqual({detailsColumns: 1, askBeforeTurningOff: true});
  });

  it('loads settings stored before confirmation was added', () => {
    expect(parseSettings({detailsColumns: 2})).toEqual({detailsColumns: 2, askBeforeTurningOff: true});
  });

  it('uses defaults only for settings fields with invalid values', () => {
    expect(parseSettings({detailsColumns: 1, askBeforeTurningOff: 'false'})).toEqual({
      detailsColumns: 1,
      askBeforeTurningOff: true,
    });
    expect(parseSettings({detailsColumns: 3, askBeforeTurningOff: false})).toEqual({
      detailsColumns: 1,
      askBeforeTurningOff: false,
    });
  });

  it('uses all defaults for a non-object value', () => {
    expect(parseSettings(null)).toBe(DEFAULT_SETTINGS);
  });
});
