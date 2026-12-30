// @vitest-environment node

import {strToU8, zipSync} from 'fflate';
import {describe, expect, it} from 'vitest';

import {
  createMgmtClient,
  formatEntry,
  install,
  isMaintenance,
  mergeNames,
  servicesOff,
  servicesOn,
  waitForState,
} from './mgmt.js';

const archiveOf = (name) => zipSync({'manifest.json': strToU8(JSON.stringify({name}))});
const INSTALL_DIGEST = 'a'.repeat(64);

const entry = (name, fields = {}) => ({name, approval: 'approved', enabled: true, review: {kind: 'service'},
  ...fields});

const json = (status, body) => new Response(JSON.stringify(body), {status});

/**
 * A fake mndwd behind `fetch`: `plugins` is its list, `refuse` maps `METHOD path` to an error code answered with
 * 409. Every request lands in `requests`; `calls` lists the mutating ones as `path name`.
 */
const fakeDaemon = ({plugins = [], refuse = {}, uploaded = {}} = {}) => {
  const requests = [];
  const calls = [];
  const find = (name) => plugins.find((item) => item.name === name);

  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const key = `${init.method} ${path}`;

    requests.push({path, ...init});

    if (refuse[key] !== undefined) {
      return json(409, {error: {code: refuse[key], message: 'refused', detail: null}});
    }

    if (key === 'GET /api/mgmt/list') {
      return json(200, {plugins});
    }

    if (key === 'POST /api/mgmt/upload') {
      const added = {...uploaded, approval: 'pending', enabled: false};

      plugins.push(added);
      calls.push(`upload ${added.name}`);

      return json(202, added);
    }

    const body = JSON.parse(init.body);
    const name = body.name;
    const action = path.split('/').at(-1);

    if (action === 'approve' && find(name)?.installDigest !== undefined && body.install !== find(name).installDigest) {
      return json(409, {error: {code: 'CONFLICT', message: 'install digest required', detail: null}});
    }

    calls.push(`${action} ${name}`);

    if (action === 'delete') {
      plugins.splice(plugins.indexOf(find(name)), 1);

      return json(200, {ok: true});
    }

    Object.assign(
      find(name),
      {approve: {approval: 'approved', enabled: true}, enable: {enabled: true}, disable: {
        enabled: false,
      }}[action],
    );

    return json(200, find(name));
  };

  return {client: createMgmtClient({url: 'http://router:8080/', cookie: 'session=1', fetchImpl}), requests, calls};
};

describe('createMgmtClient', () => {
  it('sends the session cookie, and the CSRF header with every POST', async () => {
    const {client, requests} = fakeDaemon({plugins: [entry('a')]});

    await client.list();
    await client.disable('a');
    await client.upload(archiveOf('b'));

    expect(requests.map(({path, headers}) => [path, headers])).toEqual([
      ['/api/mgmt/list', {cookie: 'session=1'}],
      ['/api/mgmt/disable', {cookie: 'session=1', 'x-mndw-csrf': '1', 'content-type': 'application/json'}],
      ['/api/mgmt/upload', {cookie: 'session=1', 'x-mndw-csrf': '1', 'content-type': 'application/zip'}],
    ]);
    expect(requests[1].body).toBe('{"name":"a"}');
  });

  it('turns a refused call into an error with the status, the code and the body', async () => {
    const {client} = fakeDaemon({plugins: [entry('a')], refuse: {'POST /api/mgmt/enable': 'BACKEND_MAINTENANCE'}});
    const error = await client.enable('a').catch((caught) => caught);

    expect(error.message).toBe(
      'POST /api/mgmt/enable: HTTP 409 BACKEND_MAINTENANCE: '
        + '{"error":{"code":"BACKEND_MAINTENANCE","message":"refused","detail":null}}',
    );
    expect(isMaintenance(error)).toBe(true);
  });

  it('refuses first-install approval without the list digest', async () => {
    const {client} = fakeDaemon({
      plugins: [entry('p', {approval: 'pending', enabled: false, installDigest: INSTALL_DIGEST})],
    });

    await expect(client.approve('p')).rejects.toMatchObject({status: 409, code: 'CONFLICT'});
    await expect(client.approve('p', INSTALL_DIGEST)).resolves.toMatchObject({approval: 'approved', enabled: true});
  });
});

describe('install', () => {
  it.each([
    ['absent', [], false, ['upload p', 'approve p'], ['uploaded', 'approved']],
    ['pending', [entry('p', {approval: 'pending', enabled: false, installDigest: INSTALL_DIGEST})], false, [
      'approve p',
    ], ['approved']],
    ['disabled', [entry('p', {enabled: false})], false, ['enable p'], ['enabled']],
    ['enabled', [entry('p')], false, [], []],
    ['enabled, replaced', [entry('p')], true, ['delete p', 'upload p', 'approve p'], [
      'deleted',
      'uploaded',
      'approved',
    ]],
  ])('%s: does only what is missing', async (_state, plugins, replace, expectedCalls, expectedSteps) => {
    const {client, calls} = fakeDaemon({plugins, uploaded: entry('p', {installDigest: INSTALL_DIGEST})});

    expect(await install(client, {archive: archiveOf('p'), replace})).toEqual({name: 'p', steps: expectedSteps});
    expect(calls).toEqual(expectedCalls);
  });
});

describe('waitForState', () => {
  const clock = () => {
    let time = 0;

    return {now: () => time, pause: async (ms) => void (time += ms)};
  };

  const listing = (...states) => ({
    list: async () => [entry('p', {runtime: {state: states.length > 1 ? states.shift() : states[0]}})],
  });

  it('returns once the state is reached', async () => {
    await expect(waitForState(listing('starting', 'ready'), {name: 'p', state: 'ready', timeoutMs: 1000, ...clock()}))
      .resolves.toBeUndefined();
  });

  it('gives up at once on failed, and at the deadline otherwise', async () => {
    await expect(waitForState(listing('failed'), {name: 'p', state: 'ready', timeoutMs: 1000, ...clock()}))
      .rejects.toThrow('p failed instead of becoming ready');
    await expect(waitForState(listing('starting'), {name: 'p', state: 'ready', timeoutMs: 1000, ...clock()}))
      .rejects.toThrow('p is starting, not ready, after 1000 ms');
  });
});

describe('services', () => {
  it('disables enabled service plugins except the kept ones, and enables the installed ones again', async () => {
    const {client, calls} = fakeDaemon({
      plugins: [
        entry('mws-page'),
        entry('terminal-page'),
        entry('exec-widget', {review: {kind: 'exec'}}),
        entry('no-backend', {review: undefined}),
        entry('off', {enabled: false}),
      ],
    });

    expect(await servicesOff(client, {keep: ['terminal-page']})).toEqual(['mws-page']);
    expect(await servicesOn(client, ['mws-page', 'gone'])).toEqual({enabled: ['mws-page'], missing: ['gone']});
    expect(calls).toEqual(['disable mws-page', 'enable mws-page']);
  });

  it('keeps the names saved by an earlier run', () => {
    expect(mergeNames(['mws-page'], ['terminal-page', 'mws-page'])).toEqual(['mws-page', 'terminal-page']);
  });
});

describe('formatEntry', () => {
  it('prints name, approval, enabled and runtime state', () => {
    expect(formatEntry(entry('p', {runtime: {state: 'ready'}}))).toBe('p approved enabled ready');
    expect(formatEntry(entry('q', {enabled: false, review: undefined}))).toBe('q approved disabled -');
  });
});
