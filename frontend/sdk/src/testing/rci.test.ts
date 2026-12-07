import {firstValueFrom} from 'rxjs';
import {describe, expect, it} from 'vitest';
import {createTestPluginContext} from './plugin-context.js';
import {createTestRci} from './rci.js';
import {TestUnexpectedRequestError} from './unexpected-request.js';

describe('createTestRci', () => {
  it('answers query() from the table through a plugin context and logs the request', async () => {
    const rci = createTestRci({'show.version': {title: '5.0'}});
    const fixture = createTestPluginContext({device: {rci}});

    await expect(fixture.context.device.rci.query({path: 'show.version'})).resolves.toEqual({title: '5.0'});
    expect(rci.requests).toEqual([{method: 'queue', query: {path: 'show.version'}}]);
    expect(rci.queries).toEqual([{path: 'show.version'}]);
  });

  it('answers a batch with one result per query in order, undefined for an empty answer', async () => {
    const rci = createTestRci({'show.a': {a: 1}, 'show.b': undefined});
    const queries = [{path: 'show.a'}, {path: 'show.b'}];

    await expect(firstValueFrom(rci.execute(queries))).resolves.toEqual([{a: 1}, undefined]);
    expect(rci.requests[0]).toEqual({method: 'execute', query: queries});
    expect(rci.queries).toEqual(queries);
  });

  it('passes the query to an answer function, sync or async', async () => {
    const rci = createTestRci({
      'show.sync': (query) => ({data: query.data}),
      'show.async': (query) => Promise.resolve({data: query.data}),
    });

    await expect(firstValueFrom(rci.queue({path: 'show.sync', data: {n: 1}}))).resolves.toEqual({data: {n: 1}});
    await expect(firstValueFrom(rci.queue([{path: 'show.async', data: 2}, {path: 'show.sync', data: 3}])))
      .resolves.toEqual([{data: 2}, {data: 3}]);
  });

  it('fails with an Error answer', async () => {
    const failure = new Error('router offline');
    const rci = createTestRci({'show.version': failure});

    await expect(firstValueFrom(rci.queue({path: 'show.version'}))).rejects.toBe(failure);
    expect(rci.unexpected).toEqual([]);
  });

  it('fails an undescribed command, records it, and assertNoUnexpected throws', async () => {
    const rci = createTestRci({'show.known': {}});
    const fixture = createTestPluginContext({device: {rci}});
    const failure = fixture.context.device.rci.query({path: 'show.other'});

    await expect(failure).rejects.toBeInstanceOf(TestUnexpectedRequestError);
    await expect(failure).rejects.toThrow(/unexpected command "show.other".*"show.known"/);
    expect(rci.unexpected).toHaveLength(1);
    expect(() => rci.assertNoUnexpected()).toThrow(/1 unexpected request/);
  });

  it('fails a whole batch when one command is undescribed', async () => {
    const rci = createTestRci({'show.a': {}});

    await expect(firstValueFrom(rci.queue([{path: 'show.a'}, {path: 'show.b'}]))).rejects.toThrow('show.b');
  });

  it('lets a test add or replace an answer later', async () => {
    const rci = createTestRci();

    rci.answer('show.version', {n: 1});
    rci.answer('show.version', {n: 2});

    await expect(firstValueFrom(rci.queue({path: 'show.version'}))).resolves.toEqual({n: 2});
  });

  it('keeps background processes unconfigured', () => {
    const rci = createTestRci();

    expect(() => rci.initBackgroundProcess({path: 'x'})).toThrow('not configured');
    expect(() => rci.queueBackgroundProcess({path: 'x'})).toThrow('not configured');
  });

  it('delivers a throwing answer function as an erroring observable', async () => {
    const failure = new Error('answer broke');
    const rci = createTestRci({
      'show.a': () => {
        throw failure;
      },
      'show.b': {},
    });

    const single = rci.queue({path: 'show.a'});
    const batch = rci.execute([{path: 'show.b'}, {path: 'show.a'}]);

    await expect(firstValueFrom(single)).rejects.toBe(failure);
    await expect(firstValueFrom(batch)).rejects.toBe(failure);
  });

  it('wraps a thrown non-Error value', async () => {
    const rci = createTestRci({
      'show.a': () => {
        throw 'plain string'; // eslint-disable-line no-throw-literal, @typescript-eslint/only-throw-error
      },
    });

    await expect(firstValueFrom(rci.queue({path: 'show.a'}))).rejects.toThrow('plain string');
  });
});
