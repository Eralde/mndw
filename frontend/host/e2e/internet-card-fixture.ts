import '@mndw/sdk/tokens.css';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import '@mndw/ui/styles.css';
import {createTranslator} from '@mndw/sdk/svelte';
import {STATUS_TYPE} from '@rci-tools/interfaces';
import {createTestI18n} from '@mndw/sdk/testing';
import {flushSync, mount, unmount} from 'svelte';
import {get} from 'svelte/store';
import ConnectionCard from '../../../plugins/builtin/internet-widget/src/components/ConnectionCard.svelte';
import {createCollection} from '../../../plugins/builtin/internet-widget/src/fixtures/model-fixture.js';
import {buildConnections} from '../../../plugins/builtin/internet-widget/src/model/connections.js';
import en from '../../../plugins/builtin/internet-widget/i18n/en.json';
import ru from '../../../plugins/builtin/internet-widget/i18n/ru.json';
import '../src/styles/global.css';

defineMndwUi({iconSpriteUrl});

interface CardOptions {
  locale: 'ru' | 'en';
  width: number;
  status: string;
  name: string;
  theme: string;
}

declare global {
  interface Window {
    cardReady: boolean;
    renderCard: (options: Partial<CardOptions>) => void;
  }
}

// The real card on a real model of a device. `?w=` is the width of the tile (the `mndw-tile` container, as the host
// measures it), `?status=` an entity status (the card shows its text from the catalog), `?name=` the name of the connection.
// `window.renderCard()` draws another card without a reload.
const catalogs = {ru, en} as Record<string, Record<string, string>>;
let current: {unmount: () => void} | null = null;

function render(options: CardOptions): void {
  const app = document.getElementById('app');
  const catalog = catalogs[options.locale] ?? {};

  document.documentElement.dataset.theme = options.theme;
  document.documentElement.lang = options.locale;

  current?.unmount();
  app?.replaceChildren();

  const translator = get(createTranslator(createTestI18n(catalog, options.locale)));
  const connection = buildConnections(createCollection())[0];

  if (connection === undefined) {
    throw new Error('The model fixture has no connection');
  }

  const connected = options.status.startsWith('CONNECTED');

  connection.root.description.readConfig = (): string => options.name;
  connection.root.getStatus = (): ReturnType<typeof connection.root.getStatus> =>
    ({status: options.status, type: connected ? STATUS_TYPE.SUCCESS : STATUS_TYPE.WARNING}) as never;
  connection.root.getCurrentUptime = (): number => 273_600;

  const tile = document.createElement('div');
  const body = document.createElement('div');
  const mountPoint = document.createElement('div');
  const widget = document.createElement('section');
  const content = document.createElement('div');

  tile.className = 'fixture-tile';
  tile.style.width = `${options.width + 18}px`;
  body.className = 'mndw-grid-tile__body';
  mountPoint.className = 'mndw-grid-tile__mount';
  widget.className = 'internet-widget';
  content.className = 'internet-widget__content';

  widget.append(content);
  mountPoint.append(widget);
  body.append(mountPoint);
  tile.append(body);
  app?.append(tile);

  const card = mount(
    ConnectionCard,
    {
      target: content,
      props: {
        connection,
        translator,
        monotonicNow: 0,
        sampledAt: 0,
        switchesDisabled: false,
        switching: false,
        notice: null,
        onToggle: (): void => undefined,
        chartShown: false,
        traffic: null,
        trafficProblem: null,
        clock: null,
        onToggleChart: (): void => undefined,
        detailsShown: false,
        detailsColumns: 1,
        stat: null,
        routes: null,
        nameServers: null,
        onToggleDetails: (): void => undefined,
      },
    },
  );

  flushSync();

  current = {unmount: (): void => void unmount(card)};
}

const query = new URLSearchParams(location.search);
const initial: CardOptions = {
  locale: query.get('locale') === 'ru' ? 'ru' : 'en',
  width: Number(query.get('w') ?? '480'),
  status: query.get('status') ?? 'PING_CHECK_FAILURE',
  name: query.get('name') ?? 'Provider',
  theme: query.get('theme') ?? 'light',
};
let last = initial;

window.renderCard = (options): void => {
  last = {...last, ...options};

  render(last);
};

render(initial);

window.cardReady = true;
