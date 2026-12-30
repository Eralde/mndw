import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

import {decodeHistoryEvents, decodeHistoryQuery} from '../history-client.js';
import {createTestPluginContext} from './plugin-context.js';
import type {TestHistoryOptions} from './history.js';

const golden = (name: string): unknown => {
  return JSON.parse(readFileSync(new URL(`../../fixtures/history/history-${name}.json`, import.meta.url), 'utf8'));
};

interface AutoStepCase {
  readonly name: string;
  readonly seriesStep: '1m' | '5m';
  readonly keyed: boolean;
  readonly maxKeys: number;
  readonly fieldCount: number;
  readonly selectedFieldCount: number;
  readonly selectedKeyCount: number;
  readonly nowMs: number;
  readonly fromMs: number;
  readonly toMs: number;
  readonly expectedStep: '1m' | '5m' | '1h' | '1d';
  readonly tooLarge?: boolean;
}

const autoStepCases = (JSON.parse(
  readFileSync(new URL('../../fixtures/history/auto-step-cases.json', import.meta.url), 'utf8'),
) as {cases: AutoStepCase[]}).cases;

// The data the daemon's golden test records (`TestHistoryHTTPGoldens`), as the fake is seeded.
const SEED: TestHistoryOptions = {
  series: {
    wan: {
      kind: 'gauge',
      fields: ['up', 'rtt'],
      buckets: [{timeMs: 1_800_000_600_000, values: {up: 1, rtt: 12.5}}],
    },
    traffic: {
      kind: 'counter',
      step: '5m',
      keyed: true,
      fields: ['rx', 'tx'],
      buckets: [{timeMs: 1_800_000_600_000, key: 'router', values: {rx: 40, tx: 70}, count: 3, reset: true}],
    },
    outages: {
      kind: 'event',
      types: ['down', 'up'],
      events: [
        {timeMs: 1_800_000_600_000, type: 'down'},
        {timeMs: 1_800_000_570_000, type: 'up', key: 'wan0', value: 12.5},
      ],
    },
  },
};

const historyOf = (options: TestHistoryOptions = SEED) => createTestPluginContext({history: options});

describe('the history fake answers as the daemon does', () => {
  it('matches the gauge golden for the golden request', async () => {
    const request = {from: 1_800_000_600_000, to: 1_800_000_720_000, step: '1m'} as const;
    const answer = await historyOf().context.history.query('wan', request);

    expect(answer).toEqual(decodeHistoryQuery(golden('query')));
  });

  it('matches the counter golden for the golden request', async () => {
    const request = {from: 1_800_000_600_000, to: 1_800_001_200_000, step: '5m', keys: ['router']} as const;
    const answer = await historyOf().context.history.query('traffic', request);

    expect(answer).toEqual(decodeHistoryQuery(golden('counter-query')));
  });

  it('matches the events golden for the golden request', async () => {
    const request = {from: 1_800_000_540_000, to: 1_800_000_660_000};
    const answer = await historyOf().context.history.events('outages', request);

    expect(answer).toEqual(decodeHistoryEvents(golden('events')));
  });

  it('refuses what the daemon refuses with 400', async () => {
    const {context} = historyOf();
    const range = {from: 1_800_000_000_000, to: 1_800_000_600_000};
    const refusals = [
      context.history.query('missing', range),
      context.history.query('wan', {...range, fields: ['nope']}),
      context.history.query('wan', {...range, keys: ['router']}),
      context.history.query('wan', {...range, fields: ['up', 'up']}),
      context.history.query('outages', range),
      context.history.events('wan', range),
      context.history.events('outages', {...range, types: ['sideways']}),
      context.history.query('traffic', {...range, step: '1m'}),
    ];

    for (const refusal of refusals) {
      await expect(refusal).rejects.toMatchObject({code: 'REFUSED', status: 400});
    }
  });

  it('refuses a range with more than 200000 values as TOO_LARGE', async () => {
    const {context} = historyOf();
    const request = {from: 1_800_000_000_000, to: 1_800_000_000_000 + 200_001 * 60_000, step: '1m',
      fields: ['up']} as const;

    await expect(context.history.query('wan', request)).rejects.toMatchObject({code: 'TOO_LARGE', status: 400});
  });

  it.each([
    {name: 'traffic 1h for 100 days', step: '1h', days: 100, seriesStep: '5m', maxKeys: 256, fields: ['rx', 'tx']},
    {name: 'traffic 5m for 7 days', step: '5m', days: 7, seriesStep: '5m', maxKeys: 256, fields: ['rx', 'tx']},
    {name: 'wide 1m for 12 hours', step: '1m', days: 0.5, seriesStep: '1m', maxKeys: 64,
      fields: ['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7']},
  ])('uses the store size check for empty keyed series: $name', async (test) => {
    const to = 1_800_000_600_000;
    const {context} = historyOf({
      nowMs: to,
      series: {
        series: {
          kind: 'counter',
          step: test.seriesStep as '1m' | '5m',
          keyed: true,
          maxKeys: test.maxKeys,
          fields: test.fields,
          buckets: [],
        },
      },
    });

    await expect(context.history.query(
      'series',
      {
        from: to - test.days * 24 * 60 * 60 * 1000,
        to,
        step: test.step as '1m' | '5m' | '1h',
      },
    )).rejects.toMatchObject({code: 'TOO_LARGE', status: 400});
  });

  it.each(autoStepCases)('selects $expectedStep for shared auto-step case: $name', async (test) => {
    const fields = Array.from({length: test.fieldCount}, (_value, index) => `field-${index}`);
    const selectedFields = fields.slice(0, test.selectedFieldCount);
    const keys = Array.from({length: test.selectedKeyCount}, (_value, index) => `key-${index}`);
    const {context} = historyOf({
      nowMs: test.nowMs,
      series: {
        series: {
          kind: 'gauge',
          step: test.seriesStep,
          keyed: test.keyed,
          maxKeys: test.maxKeys,
          fields,
          buckets: [],
        },
      },
    });
    const request = {
      from: test.fromMs,
      to: test.toMs,
      step: 'auto',
      ...(keys.length > 0 ? {keys} : {}),
      ...(selectedFields.length > 0 ? {fields: selectedFields} : {}),
    } as const;

    if (test.tooLarge === true) {
      await expect(context.history.query('series', request)).rejects.toMatchObject({code: 'TOO_LARGE', status: 400});

      return;
    }

    await expect(context.history.query('series', request)).resolves.toMatchObject({step: test.expectedStep});
  });

  it('refuses to answer a coarser query from fine seeded rows without rolling them up', async () => {
    const {context} = historyOf({
      series: {
        wan: {
          kind: 'gauge',
          fields: ['up'],
          buckets: [{timeMs: 1_799_395_200_000, values: {up: 1}}],
        },
      },
    });
    const range = {from: 1_799_395_200_000, to: 1_800_000_000_000};

    await expect(context.history.query('wan', {...range, step: '5m'})).rejects.toMatchObject({
      code: 'REFUSED',
      status: 400,
      message: expect.stringContaining('cannot roll up 1m buckets to 5m'),
    });
    await expect(context.history.query('wan', {...range, step: 'auto'})).rejects.toMatchObject({
      code: 'REFUSED',
      status: 400,
      message: expect.stringContaining('auto chose 5m using nowMs='),
    });
  });

  it('uses the end of the newest seeded bucket as its default clock', async () => {
    const to = 1_800_000_000_000;
    const {context} = historyOf({
      series: {
        wan: {
          kind: 'gauge',
          fields: ['up'],
          buckets: [{timeMs: to + 36 * 24 * 60 * 60 * 1000, values: {up: 1}}],
        },
      },
    });

    await expect(context.history.query(
      'wan',
      {
        from: to - 24 * 60 * 60 * 1000,
        to,
        step: 'auto',
      },
    )).resolves.toMatchObject({step: '1h'});
  });

  it('excludes buckets at and after `to` from keys and the response size cap', async () => {
    const to = 1_800_000_000_000;
    const from = to - 100_001 * 60_000;
    const {context} = historyOf({
      nowMs: to,
      series: {
        traffic: {
          kind: 'counter',
          step: '1m',
          keyed: true,
          maxKeys: 2,
          fields: ['rx'],
          buckets: [
            {timeMs: to - 60_000, key: 'active', values: {rx: 1}},
            {timeMs: to + 60_000, key: 'future', values: {rx: 2}},
          ],
        },
      },
    });

    const answer = await context.history.query('traffic', {from, to, step: '1m'});

    expect(Object.keys(answer.keys)).toEqual(['active']);
    expect(answer.times).toHaveLength(100_001);
  });

  it('uses active keys for the store size check and returned keys for the response check', async () => {
    const from = 1_800_000_000_000;
    const range = {from, to: from + 100 * 24 * 60 * 60 * 1000, step: '1h'} as const;
    const oldOnly = historyOf({
      series: {
        traffic: {
          kind: 'counter',
          step: '5m',
          keyed: true,
          maxKeys: 256,
          fields: ['rx', 'tx'],
          buckets: [{timeMs: from, step: '1h', key: 'router', values: {rx: 1, tx: 2}}],
        },
      },
    });
    const active = historyOf({
      series: {
        traffic: {
          kind: 'counter',
          step: '5m',
          keyed: true,
          maxKeys: 256,
          fields: ['rx', 'tx'],
          buckets: [
            {timeMs: from, step: '1h', key: 'router', values: {rx: 1, tx: 2}},
            {timeMs: range.to - 60 * 60 * 1000, step: '1h', key: 'router', values: {rx: 3, tx: 4}},
          ],
        },
      },
    });

    await expect(oldOnly.context.history.query('traffic', range)).rejects.toMatchObject({
      code: 'TOO_LARGE',
      status: 400,
    });
    await expect(active.context.history.query('traffic', range)).resolves.toMatchObject({step: '1h'});
  });

  it('returns empty buckets for an unknown selected key', async () => {
    const from = 1_800_000_000_000;
    const {context} = historyOf({
      series: {
        traffic: {kind: 'counter', step: '5m', keyed: true, maxKeys: 256, fields: ['rx', 'tx'], buckets: []},
      },
    });
    const answer = await context.history.query(
      'traffic',
      {
        from,
        to: from + 60 * 60 * 1000,
        step: '1h',
        keys: ['unknown'],
      },
    );

    expect(Object.keys(answer.keys)).toEqual(['unknown']);

    if (answer.kind !== 'counter') {
      throw new Error('traffic query was not a counter response');
    }

    expect(answer.keys.unknown?.rx?.sum.every((value) => value === null)).toBe(true);
  });

  it('refuses named rows beyond retention and file-removal slack', async () => {
    const nowMs = 1_800_000_000_000;
    const {context} = historyOf({
      nowMs,
      series: {
        wan: {
          kind: 'gauge',
          fields: ['up'],
          buckets: [{timeMs: nowMs - 5 * 24 * 60 * 60 * 1000, values: {up: 1}}],
        },
      },
    });

    await expect(context.history.query(
      'wan',
      {
        from: nowMs - 7 * 24 * 60 * 60 * 1000,
        to: nowMs,
        step: '1m',
      },
    )).rejects.toMatchObject({
      code: 'REFUSED',
      status: 400,
      message: expect.stringContaining('2-day'),
    });
  });

  it('names auto and nowMs when auto selects a step with stale seeded rows', async () => {
    const nowMs = 1_800_000_000_000;
    const rowTimeMs = Math.floor((nowMs - 108 * 24 * 60 * 60 * 1000) / (24 * 60 * 60 * 1000))
      * 24 * 60 * 60 * 1000;
    const {context} = historyOf({
      nowMs,
      series: {
        wan: {
          kind: 'gauge',
          keyed: true,
          maxKeys: 64,
          fields: ['up', 'rtt'],
          buckets: [{timeMs: rowTimeMs, step: '1d', key: 'router', values: {up: 1, rtt: 12.5}}],
        },
      },
    });

    await expect(context.history.query(
      'wan',
      {
        from: rowTimeMs,
        to: nowMs,
        step: 'auto',
      },
    )).rejects.toMatchObject({
      code: 'REFUSED',
      status: 400,
      message: expect.stringContaining('auto chose 1d using nowMs='),
    });
  });

  it('returns the newest events first and honors limit and types', async () => {
    const {context} = historyOf({
      series: {
        outages: {
          kind: 'event',
          types: ['down', 'up'],
          events: [
            {timeMs: 1_800_000_001_000, type: 'down'},
            {timeMs: 1_800_000_003_000, type: 'up'},
            {timeMs: 1_800_000_002_000, type: 'down'},
          ],
        },
      },
    });
    const range = {from: 1_800_000_000_000, to: 1_800_000_005_000};
    const all = await context.history.events('outages', {...range, limit: 2});
    const downs = await context.history.events('outages', {...range, types: ['down']});

    expect(all.events.map((event) => event.timeMs)).toEqual([1_800_000_003_000, 1_800_000_002_000]);
    expect(downs.events.map((event) => event.type)).toEqual(['down', 'down']);
  });

  it('leaves out an event exactly at `to` and orders one millisecond by type, as the daemon does', async () => {
    const at = 1_800_000_002_000;
    const {context} = historyOf({
      series: {
        outages: {
          kind: 'event',
          types: ['down', 'up'],
          events: [{timeMs: at, type: 'up'}, {timeMs: at, type: 'down'}, {timeMs: at + 1000, type: 'down'}],
        },
      },
    });
    const answer = await context.history.events('outages', {from: at - 1000, to: at + 1000});

    expect(answer.events.map((event) => event.type)).toEqual(['down', 'up']);
    expect(answer.events.every((event) => event.timeMs === at)).toBe(true);
  });

  it('returns only the keys that were asked for', async () => {
    const {context} = historyOf({
      series: {
        traffic: {
          kind: 'counter',
          keyed: true,
          fields: ['rx'],
          buckets: [
            {timeMs: 1_800_000_600_000, key: 'router', values: {rx: 1}},
            {timeMs: 1_800_000_600_000, key: 'phone', values: {rx: 2}},
          ],
        },
      },
    });
    const range = {from: 1_800_000_600_000, to: 1_800_000_660_000, step: '1m'} as const;
    const some = await context.history.query('traffic', {...range, keys: ['phone']});
    const every = await context.history.query('traffic', range);

    expect([Object.keys(some.keys), Object.keys(every.keys).sort()]).toEqual([['phone'], ['phone', 'router']]);
  });

  it('answers with the rows of the step that was asked for, and none that start before `from` except for 1d', async () => {
    const hour = 3_600_000;
    const day = 24 * hour;
    const base = 1_800_000_000_000 - 1_800_000_000_000 % day + 5 * hour;
    const {context} = historyOf({
      series: {
        wan: {
          kind: 'gauge',
          fields: ['up'],
          buckets: [
            {timeMs: base + 60_000, values: {up: 2}},
            {timeMs: base + 120_000, values: {up: 4}},
            {timeMs: base, step: '1h', values: {up: 3}},
            {timeMs: base - 5 * hour, step: '1d', values: {up: 5}},
          ],
        },
      },
    });
    const from = base + 60_001;
    const countsOf = async (step: '1m' | '1h' | '1d', to: number): Promise<readonly number[]> => {
      const answer = await context.history.query('wan', {from, to, step});

      return answer.kind === 'gauge' ? answer.keys[''].up.count : [];
    };

    // The first bucket starts before `from` and holds only what was recorded from `from` on.
    expect(await countsOf('1m', base + 180_000)).toEqual([0, 1]);
    expect(await countsOf('1h', base + 2 * hour)).toEqual([0, 0]);
    expect(await countsOf('1d', base + 2 * hour)).toEqual([1]);
  });

  it('answers each step with its own rows', async () => {
    const hour = 3_600_000;
    const base = 1_800_000_000_000 - 1_800_000_000_000 % hour;
    const {context} = historyOf({
      series: {
        wan: {
          kind: 'gauge',
          fields: ['up'],
          buckets: [{timeMs: base, values: {up: 1}}, {timeMs: base, step: '1h', values: {up: 3}}],
        },
      },
    });
    const first = async (step: '1m' | '1h'): Promise<number | undefined> => {
      const answer = await context.history.query('wan', {from: base, to: base + hour, step});

      return answer.kind === 'gauge' ? answer.keys[''].up.avg[0] : undefined;
    };

    expect([await first('1m'), await first('1h')]).toEqual([1, 3]);
  });

  it('fails when the fixture could not have come from the daemon', () => {
    const wan = {kind: 'gauge', fields: ['up']} as const;

    expect(() => historyOf({series: {wan: {...wan, buckets: [{timeMs: 1_800_000_000_001, values: {up: 1}}]}}})).toThrow(
      'boundary',
    );
    expect(() => historyOf({series: {wan: {...wan, buckets: [{timeMs: 1_800_000_000_000, values: {down: 1}}]}}}))
      .toThrow('undeclared field');
    expect(() => historyOf({series: {out: {kind: 'event', types: ['down'], events: [{timeMs: 1, type: 'up'}]}}}))
      .toThrow('undeclared type');
  });
});

describe('the history fake keeps the host rules', () => {
  it('rejects every call with NOT_FOUND when no series are declared', async () => {
    const {context} = createTestPluginContext();

    await expect(context.history.status()).rejects.toMatchObject({code: 'NOT_FOUND', status: 404});
    await expect(context.history.query('wan', {from: 1_800_000_000_000, to: 1_800_000_000_001})).rejects
      .toMatchObject({code: 'NOT_FOUND'});
  });

  it('rejects with UNAVAILABLE while the store is closed and answers once it opens', async () => {
    const fixture = historyOf();

    fixture.history.setAvailable(false);

    await expect(fixture.context.history.status()).rejects.toMatchObject({code: 'UNAVAILABLE', status: 503});

    fixture.history.setAvailable(true);

    await expect(fixture.context.history.status()).resolves.toMatchObject({enabled: true});
  });

  it('answers reads with telemetry off: only `enabled` of the status says so', async () => {
    const fixture = historyOf({...SEED, status: {enabled: false}});

    await expect(fixture.context.history.status()).resolves.toMatchObject({enabled: false});
    await expect(fixture.context.history.events('outages', {from: 1_800_000_000_000, to: 2_000_000_000_000})).resolves
      .toMatchObject({
        events: [{type: 'down'}, {type: 'up'}],
      });
  });

  it('reports the main-area limit in status', async () => {
    const fixture = historyOf();

    await expect(fixture.context.history.status()).resolves.toMatchObject({
      mainArea: {usedBytes: 0, limitBytes: 16 * 1024 * 1024},
    });
  });

  it('rejects with AbortError after the context ends and for an aborted call signal, whatever the reason', async () => {
    const fixture = historyOf();
    const reasons: unknown[] = [undefined, new Error('stop'), 'stop', AbortSignal.abort(new Error('x')).reason];

    for (const reason of reasons) {
      const controller = new AbortController();

      controller.abort(reason);

      await expect(fixture.context.history.status({signal: controller.signal})).rejects.toMatchObject({
        name: 'AbortError',
      });
    }

    fixture.unmount();

    await expect(fixture.context.history.status()).rejects.toMatchObject({name: 'AbortError'});
  });

  it('records the calls the plugin made', async () => {
    const fixture = historyOf();

    await fixture.context.history.status();
    await fixture.context.history.events('outages', {from: 1_800_000_000_000, to: 1_800_000_000_010});

    expect(fixture.history.statusCalls).toBe(1);
    expect(fixture.history.eventsCalls).toEqual([
      {series: 'outages', options: {from: 1_800_000_000_000, to: 1_800_000_000_010}},
    ]);
  });
});
