import {unzipSync} from 'fflate';

import {sleep} from './transport.js';

export const MAINTENANCE_CODE = 'BACKEND_MAINTENANCE';

// Approval installs declared opkg packages (mndwd allows that 3 minutes); every other call is quick.
const POST_TIMEOUT_MS = 200_000;
const GET_TIMEOUT_MS = 15_000;
const WAIT_INTERVAL_MS = 500;

/** A call mndwd refused, or one that never got an answer (`status` 0). */
export class MgmtError extends Error {
  constructor({method, path, status, code, body}) {
    const detail = status === 0 ? body : `HTTP ${status}${code ? ` ${code}` : ''}: ${body}`;

    super(`${method} ${path}: ${detail}`);
    this.name = 'MgmtError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export const isMaintenance = (error) => error instanceof MgmtError && error.code === MAINTENANCE_CODE;

const errorCode = (text) => {
  try {
    return JSON.parse(text)?.error?.code ?? '';
  } catch {
    return '';
  }
};

/**
 * The `/api/mgmt/*` calls behind a logged-in session. `cookie` is what `login` returned; every POST carries the
 * CSRF header the authz middleware asks for. Each call resolves to the response text of a 2xx answer.
 */
export const createMgmtClient = ({url, cookie, fetchImpl = globalThis.fetch}) => {
  const base = url.replace(/\/+$/, '');

  const call = async (method, path, {body, contentType} = {}) => {
    const headers = {cookie};

    if (method === 'POST') {
      headers['x-mndw-csrf'] = '1';
      headers['content-type'] = contentType ?? 'application/json';
    }

    let response;

    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(method === 'POST' ? POST_TIMEOUT_MS : GET_TIMEOUT_MS),
      });
    } catch (error) {
      throw new MgmtError({method, path, status: 0, code: '', body: error.message});
    }

    const text = await response.text();

    if (response.status < 200 || response.status > 299) {
      throw new MgmtError({method, path, status: response.status, code: errorCode(text), body: text.trim()});
    }

    return text;
  };

  const byName = (path) => async (name) => JSON.parse(await call('POST', path, {body: JSON.stringify({name})}));
  const approve = async (name, install) =>
    JSON.parse(
      await call('POST', '/api/mgmt/approve', {
        body: JSON.stringify({name, ...(install === undefined ? {} : {install})}),
      }),
    );

  return {
    listRaw: () => call('GET', '/api/mgmt/list'),
    list: async () => JSON.parse(await call('GET', '/api/mgmt/list')).plugins,
    runtimeRaw: () => call('GET', '/api/mgmt/runtime'),
    upload: async (archive) =>
      JSON.parse(await call('POST', '/api/mgmt/upload', {body: archive, contentType: 'application/zip'})),
    approve,
    enable: byName('/api/mgmt/enable'),
    disable: byName('/api/mgmt/disable'),
    delete: byName('/api/mgmt/delete'),
  };
};

/** `name approval enabled|disabled state`; the state is `-` for a plugin without a backend. */
export const formatEntry = (entry) =>
  [entry.name, entry.approval, entry.enabled ? 'enabled' : 'disabled', entry.runtime?.state ?? '-'].join(' ');

export const pluginNameOf = (archive) => {
  const files = unzipSync(archive, {filter: (file) => file.name === 'manifest.json'});
  const bytes = files['manifest.json'];

  if (bytes === undefined) {
    throw new Error('the archive has no manifest.json at its root');
  }

  const name = JSON.parse(new TextDecoder().decode(bytes)).name;

  if (typeof name !== 'string' || name === '') {
    throw new Error('the archive\'s manifest.json has no name');
  }

  return name;
};

/**
 * Upload, approve and enable, skipping what is done already: a plugin of the archive's name is not uploaded
 * again unless `replace` deletes it first. Returns the plugin name and the steps taken.
 */
export const install = async (client, {archive, replace = false}) => {
  const name = pluginNameOf(archive);
  const steps = [];
  let entry = (await client.list()).find((item) => item.name === name);

  if (entry !== undefined && replace) {
    await client.delete(name);
    steps.push('deleted');
    entry = undefined;
  }

  if (entry === undefined) {
    entry = await client.upload(archive);
    steps.push('uploaded');
  }

  if (entry.approval === 'pending') {
    entry = await client.approve(name, entry.installDigest);
    steps.push('approved');
  }

  if (!entry.enabled) {
    await client.enable(name);
    steps.push('enabled');
  }

  return {name, steps};
};

/**
 * Polls the list until the plugin's runtime state is `state`. A `failed` service gives up at once unless `failed`
 * is what is awaited: mndwd does not restart it on its own.
 */
export const waitForState = async (
  client,
  {name, state, timeoutMs, intervalMs = WAIT_INTERVAL_MS, now = Date.now, pause = sleep},
) => {
  const deadline = now() + timeoutMs;
  let seen = 'not installed';

  for (;;) {
    const entry = (await client.list()).find((item) => item.name === name);

    if (entry !== undefined) {
      seen = entry.runtime?.state ?? 'no backend';
    }

    if (seen === state) {
      return;
    }

    if (seen === 'failed') {
      const lastError = entry.runtime.lastError ? ` (${entry.runtime.lastError})` : '';

      throw new Error(`${name} failed instead of becoming ${state}${lastError}`);
    }

    if (now() >= deadline) {
      throw new Error(`${name} is ${seen}, not ${state}, after ${timeoutMs} ms`);
    }

    await pause(intervalMs);
  }
};

/** Disables every enabled plugin with a service backend except `keep`; returns the names it disabled. */
export const servicesOff = async (client, {keep = []}) => {
  const disabled = [];

  for (const entry of await client.list()) {
    if (entry.enabled && entry.review?.kind === 'service' && !keep.includes(entry.name)) {
      await client.disable(entry.name);
      disabled.push(entry.name);
    }
  }

  return disabled;
};

/** Enables `names` again; a plugin removed in the meantime is reported in `missing`, not refused. */
export const servicesOn = async (client, names) => {
  const installed = new Set((await client.list()).map((entry) => entry.name));
  const enabled = [];
  const missing = [];

  for (const name of names) {
    if (installed.has(name)) {
      await client.enable(name);
      enabled.push(name);
    } else {
      missing.push(name);
    }
  }

  return {enabled, missing};
};

/** One name a line; blank lines are skipped. */
export const parseNames = (text) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** The saved names plus the new ones, each once: a second `services-off` must not lose what the first disabled. */
export const mergeNames = (saved, added) => [...new Set([...saved, ...added])];
