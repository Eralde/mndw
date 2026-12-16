import {settled} from 'svelte';
import type {PluginInstance} from '@mndw/sdk';
import {
  type TestBackend,
  type TestBackendRoute,
  type TestBackendStatusRoute,
  type TestPluginContext,
  type TestRci,
  createTestBackend,
  createTestPluginContext,
  createTestRci,
} from '@mndw/sdk/testing';
import {createInstance} from '../index';
import {en} from './catalogs';
import {type Answer, golden, previewBody, statusBody} from './wire';

export type Body = Record<string, any>;

/** What the backend's routes answer, changeable between the steps of a test. */
export interface Backend {
  status: Body;
  disks: Body;
  disksStatus: number;
  copies: Body;
  copiesStatus: number;
  /** While set, the copies route waits for it before it answers. */
  copiesGate: Promise<void> | null;
  /** Answers of `settings`, `run` and `delete-copy`; null means the save works. */
  settings: Answer | null;
  run: Answer | null;
  deleteCopy: Answer | null;
  /** Answers of the cloud routes; null means the save, the send or the erase works. */
  cloudSave: Answer | null;
  /** The answer of a connection check; null means the check passes. */
  cloudCheck: Answer | null;
  cloudUpload: Answer | null;
  cloudForget: Answer | null;
  /** While set, a cloud save waits for it before it answers. */
  cloudGate: Promise<void> | null;
  previewOf: (cron: string) => Body;
  /** While set, a preview waits for it before it answers; the answer is the one of the moment it was asked. */
  previewGate: Promise<void> | null;
  /** What the router answers to the probe for the key command; a function can reject. */
  probe: () => Promise<unknown>;
  /** The password flag the router reports through the browser session; a function can reject. */
  password: () => Promise<unknown>;
  /** What the router answers to the security key; a function can reject, and the default takes the key. */
  setKey: (data: unknown) => Promise<unknown>;
  /** What the router answers to the strength check; a function can reject. */
  validate: (data: unknown) => Promise<unknown>;
  down: TestBackendRoute | null;
}

export function backendWith(change?: (backend: Backend) => void): Backend {
  const backend: Backend = {
    status: statusBody('status-ok'),
    disks: golden<Answer>('disks').body,
    disksStatus: 200,
    copies: golden<Answer>('copies').body,
    copiesStatus: 200,
    copiesGate: null,
    settings: null,
    run: null,
    deleteCopy: null,
    cloudSave: null,
    cloudCheck: null,
    cloudUpload: null,
    cloudForget: null,
    cloudGate: null,
    previewOf: previewBody,
    previewGate: null,
    probe: () => Promise.resolve({found: true}),
    password: () => Promise.resolve({'password-set': true, 'state': 'idle'}),
    setKey: () => Promise.resolve({}),
    validate: () => Promise.resolve({strength: 'good'}),
    down: null,
  };

  change?.(backend);

  return backend;
}

const answered = (answer: Answer): Response => {
  return new Response(JSON.stringify(answer.body), {status: answer.status,
    headers: {'content-type': 'application/json'}});
};

export interface Mounted {
  host: HTMLElement;
  backend: TestBackend;
  fixture: TestPluginContext;
  rci: TestRci;
  instance: PluginInstance;
  /** The bodies posted to a route, in order. */
  posted: (route: string) => unknown[];
  count: (route: string) => number;
  q: (testId: string) => HTMLElement;
  has: (testId: string) => boolean;
  unmount: () => Promise<void>;
}

/** Mounts the page against a backend that answers from `state`; `live` is what `backend.status()` reports. */
export function mountPage(
  state: Backend,
  live?: TestBackendStatusRoute,
  settingsHref?: string,
): Mounted {
  const backend = createTestBackend({
    'status': (call) => {
      if (state.down === null) {
        return state.status;
      }

      return typeof state.down === 'function' ? state.down(call) : state.down;
    },
    'disks': () => new Response(JSON.stringify(state.disks), {status: state.disksStatus}),
    'copies': async () => {
      // The answer is taken when the request arrives, not when the gate opens.
      const answer = new Response(JSON.stringify(state.copies), {status: state.copiesStatus});

      await state.copiesGate;

      return answer;
    },
    'settings': (call) => {
      if (state.settings !== null) {
        return answered(state.settings);
      }

      // A saved form is what the status reports from then on.
      state.status = {...state.status, settings: call.options.body as Body};

      return {ok: true, settings: call.options.body};
    },
    'cloud-settings': async (call) => {
      await state.cloudGate;

      const input = call.options.body as Body;

      // A check saves nothing.
      if (input.check === true) {
        return answered(state.cloudCheck ?? {status: 200, body: {ok: true}});
      }

      if (state.cloudSave !== null) {
        return answered(state.cloudSave);
      }

      // What the backend stores is what the status reports from then on; a secret becomes a "set" flag.
      const before = state.status.cloud.settings as Body;
      const settings: Body = {
        enabled: input.enabled,
        kind: input.kind,
        folder: input.folder,
        keepCloud: input.keepCloud,
        noDelete: input.noDelete,
      };

      if (input.webdav !== undefined) {
        settings.webdav = {
          url: input.webdav.url,
          user: input.webdav.user,
          passwordSet: input.webdav.password !== '' || before.webdav?.passwordSet === true,
        };
      } else {
        settings.s3 = {
          ...input.s3,
          secretKey: undefined,
          secretKeySet: input.s3.secretKey !== '' || before.s3?.secretKeySet === true,
        };
      }

      state.status = {...state.status, cloud: {...state.status.cloud, settings}};

      return {ok: true, settings};
    },
    'cloud-upload': () => answered(state.cloudUpload ?? {status: 202, body: {ok: true}}),
    'cloud-forget': () => {
      if (state.cloudForget !== null) {
        return answered(state.cloudForget);
      }

      const settings = {enabled: false, kind: 'webdav', folder: 'mndw-backups', keepCloud: 7, noDelete: false};

      state.status = {...state.status, cloud: {settings, remote: {count: 0}}};

      return {ok: true, settings};
    },
    'schedule-preview': async (call) => {
      const answer = state.previewOf((call.options.body as {cron: string}).cron);

      await state.previewGate;

      return answer;
    },
    'run': () => answered(state.run ?? {status: 202, body: {ok: true, started: true}}),
    'delete-copy': () => answered(state.deleteCopy ?? {status: 200, body: {ok: true}}),
  }, {status: live});
  const rci = createTestRci({
    'probe': () => state.probe() as Promise<object>,
    'show.system.backup.status': () => state.password() as Promise<object>,
    'system.backup.password.set': (query) => state.setKey(query.data) as Promise<object>,
    'system.backup.password.validate': (query) => state.validate(query.data) as Promise<object>,
  });
  const fixture = createTestPluginContext({kind: 'page', i18n: en, backend, device: {rci}});
  const host = document.createElement('div');

  document.body.append(host);

  const context = settingsHref === undefined
    ? fixture.context
    : {...fixture.context, navigation: {...fixture.context.navigation, href: () => settingsHref}};
  const instance = createInstance(host, context);

  return {
    host,
    backend,
    fixture,
    rci,
    instance,
    posted: (name) =>
      backend.callsOf('fetch').filter((call) => call.id === name)
        .map((call) => call.options.body),
    count: (name) => backend.callsOf('fetch').filter((call) => call.id === name).length,
    q: (testId) => {
      const found = host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

      if (found === null) {
        throw new Error(`no element with data-testid="${testId}"`);
      }

      return found;
    },
    has: (testId) => host.querySelector(`[data-testid="${testId}"]`) !== null,
    unmount: async () => {
      await instance.unmount();
      // Closes what the page left open in the overlay: its layers sit in document.body, outside `host`.
      fixture.unmount();
      host.remove();
    },
  };
}

/** Types into a field the way the element reports it. */
export async function type(
  element: HTMLElement,
  value: string,
  eventName: 'input' | 'change' = 'input',
): Promise<void> {
  (element as HTMLElement & {value: string}).value = value;
  element.dispatchEvent(new Event(eventName, {bubbles: true}));
  await settled();
}

export async function choose(element: HTMLElement, value: string): Promise<void> {
  (element as HTMLElement & {value: string}).value = value;
  element.dispatchEvent(new Event('change', {bubbles: true}));
  await settled();
}
