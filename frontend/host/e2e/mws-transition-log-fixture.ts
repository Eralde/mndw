import '@mndw/sdk/tokens.css';
import type {PluginContext} from '@mndw/sdk';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import '@mndw/ui/styles.css';
import {BehaviorSubject, Observable, of} from 'rxjs';
import {mount} from 'svelte';
import en from '../../../plugins/builtin/mws-page/i18n/en.json';
import ru from '../../../plugins/builtin/mws-page/i18n/ru.json';
import {createInstance} from '../../../plugins/builtin/mws-page/src/index';
import {createHostServices} from '../src/host-services.js';
import {createPageHeader} from '../src/pages/page-header.js';
import {createPluginOverlayService} from '../src/services/overlay/overlay-manager.svelte.js';
import {appState} from '../src/state/app.svelte.js';
import '../src/styles/global.css';
import MwsTransitionLogRoot from './MwsTransitionLogRoot.svelte';

declare global {
  interface Window {
    /** Set when the page is drawn. */
    mwsTransitionLogReady?: boolean;
    /** Sends `count` new entries down the stream, the way the device does while the page is open. */
    mwsTransitionLogPush?: (count?: number) => void;
  }
}

// The Wi-Fi system page in the host's own shell: the transition log tab, with the height and overlay chain it has on a
// device. The page opens on the mock data of the page itself (`mock=large`); `log` is the number of entries, `lang` is `en` or `ru`, `theme` is `light` or `dark`.
const params = new URLSearchParams(location.search);
const lang = params.get('lang') === 'ru' ? 'ru' : 'en';
const count = Number(params.get('log') ?? 40);
const theme = params.get('theme') === 'dark' ? 'dark' : 'light';

localStorage.clear();
localStorage.setItem('mndw:locale', lang);

const services = createHostServices();

// The pages list is empty: the shell needs none of them.
services.registry.getPages = () => [];

defineMndwUi({overlay: services.overlay, initialLocale: services.locale.initLocale(), iconSpriteUrl});
services.theme.initTheme();

document.documentElement.dataset.theme = theme;

appState.theme = theme;
appState.locale = services.locale.getLocale();
appState.authenticated = true;
appState.ready = true;
appState.deviceInfo = {deviceName: 'Home', vendor: 'Keenetic', model: 'Hopper (KN-3811)'} as never;

const NODES = ['Home', 'Living room', 'Kitchen', 'Garage'];
const CLIENTS = ['Anna laptop', 'Paul phone', 'Tablet', 'Robot vacuum'];
const stamp = (time: number): string => {
  const [, month, day, , clock] = /^\w+ (\w+) (\d+) (\d+) ([\d:]+)/.exec(new Date(time).toString()) ?? [];

  return `${month} ${day} ${clock}`;
};
const now = Date.parse('2026-12-30T21:14:00+03:00');
const log: Record<string, unknown> = {};

for (let index = 0; index < count; index += 1) {
  const kind = index % 5;

  log[String(index)] = {
    id: String(index),
    timestamp: stamp(now - index * 1000 * 60 * 7),
    mac: CLIENTS[(index * 3) % CLIENTS.length],
    ...(kind === 0 ? {} : {left: {ap: NODES[index % NODES.length], band: '5 GHz'}}),
    ...(kind === 1 ? {} : {ap: NODES[(index + 2) % NODES.length], band: '2.4 GHz'}),
    ...(kind === 3 ? {roam: 'pmk'} : kind === 4 ? {roam: 'ft'} : {}),
  };
}

type HeaderParts = Pick<Parameters<typeof createPageHeader>[0], 'header' | 'title' | 'afterTitle' | 'end'>;

let header: ReturnType<typeof createPageHeader> | undefined;

const childPath$ = new BehaviorSubject('/transition-log');

const mountPage = (node: HTMLElement): void => {
  setTimeout(() => {
    const child = document.createElement('div');

    child.className = 'mndw-page-plugin__mount';

    node.append(child);

    const fixture = createTestPluginContext({
      kind: 'page',
      i18n: createTestI18n(lang === 'ru' ? ru : en, lang),
      pageRoute: {
        childPath$,
        get childPath() {
          return childPath$.value;
        },
        navigate: (path: string) => {
          childPath$.next(path);

          return Promise.resolve(true);
        },
      },
      device: {
        info: {deviceName: 'Home', vendor: 'Keenetic', model: 'Hopper (KN-3811)'},
        rci: {
          queue: () => of({}),
          queueBackgroundProcess: () => ({
            data$: new Observable((subscriber) => {
              let pushed = 0;

              subscriber.next({log});

              window.mwsTransitionLogPush = (amount = 1) => {
                for (let step = 0; step < amount; step += 1) {
                  pushed += 1;

                  const id = `new-${pushed}`;
                  const entry = {id, timestamp: stamp(Date.now()), mac: CLIENTS[0], ap: NODES[1], band: '5 GHz'};

                  subscriber.next({log: {[id]: entry}});
                }
              };
            }),
            abort: () => true,
          }),
        },
      },
    } as never);
    const context: PluginContext = Object.create(fixture.context);

    Object.defineProperty(context, 'page', {value: header?.createMount('mws-page')});
    Object.defineProperty(
      context,
      'overlay',
      {
        value: createPluginOverlayService('mws-page', 'mws:page', services.overlayRuntime).service,
      },
    );

    void createInstance(child, context).then(() => {
      window.mwsTransitionLogReady = true;
    });
  });
};

mount(
  MwsTransitionLogRoot,
  {
    target: document.getElementById('app') as HTMLElement,
    props: {
      services,
      title: 'Wi-Fi system',
      onHeader: (parts: HeaderParts) => {
        header = createPageHeader({...parts, hostT: (key: string) => key, overlayRuntime: services.overlayRuntime});

        header.setTheme(theme);
      },
      mountPage,
    },
  },
);
