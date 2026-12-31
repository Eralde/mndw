import '@mndw/sdk/tokens.css';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import '@mndw/ui/styles.css';
import type {PageAction} from '@mndw/sdk';
import extraFeaturesBadgeStyles from '../../../plugins/builtin/mws-page/src/app/extra-features-badge.component.scss?inline';
import {mount, tick, unmount} from 'svelte';
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import PageFrame from '../src/layout/PageFrame.svelte';
import {type PageContextHost, type PageHeader, createPageHeader} from '../src/pages/page-header.js';
import {createOverlayRuntime} from '../src/services/overlay/overlay-manager.svelte.js';
import '../src/styles/global.css';

defineMndwUi({iconSpriteUrl});

const target = document.getElementById('app');

if (!(target instanceof HTMLElement)) {
  throw new Error('Page frame fixture root is missing');
}

const root = document.createElement('div');
const sidebar = document.createElement('nav');
const main = document.createElement('main');
const themeControls = document.createElement('div');

root.className = 'page-frame-fixture';
sidebar.className = 'page-frame-fixture__sidebar';

sidebar.setAttribute('aria-label', 'Fixture pages');

main.className = 'page-frame-fixture__main';
themeControls.className = 'page-frame-fixture__theme';
main.id = 'page-frame-fixture-main';

root.append(sidebar, main);
target.append(root);

type FixturePage = 'frame' | 'bare' | 'loading' | 'error' | 'status' | 'icon';

// `?status=` picks what the 'status' page draws after the title: a short or a long status as `.mndw-badge`, a status
// with a reason beside it, or the invisible placeholder a plugin draws before its first answer.
const STATUSES = {
  short: {tone: '', text: 'Off', reason: ''},
  long: {tone: 'mndw-badge--success', text: 'Runs on a schedule of the device', reason: ''},
  reason: {tone: 'mndw-badge--danger', text: 'Error', reason: 'The disk is not connected'},
  placeholder: {tone: 'mndw-badge--plain', text: '\u00a0', reason: ''},
} as const;

type FixtureStatus = keyof typeof STATUSES;

interface PageFrameHeaderParts {
  header: HTMLElement;
  title: HTMLHeadingElement;
  afterTitle: HTMLElement;
  end: HTMLElement;
}

let pageContext: PageContextHost | undefined;
let pageHeader: PageHeader | undefined;
let unmountPageFrame: (() => Promise<void>) | undefined;
let actions: readonly PageAction[] = [];
let currentTheme: 'light' | 'dark' = 'light';
const overlayRuntime = createOverlayRuntime();
const overlayTarget = document.createElement('div');

target.append(overlayTarget);
mount(OverlayHost, {target: overlayTarget, props: {runtime: overlayRuntime}});

function pageTitle(name: FixturePage): string {
  switch (name) {
    case 'bare':
      return 'Terminal fixture';
    case 'loading':
      return 'Loading fixture';
    case 'error':
      return 'Error fixture';
    case 'status':
      return 'Backup';
    case 'icon':
      return 'Wi-Fi system';
    case 'frame':
      return 'Page frame fixture with a responsive title';
  }
}

function createPageHeaderFromFrame(parts: PageFrameHeaderParts): void {
  pageHeader = createPageHeader({
    header: parts.header,
    title: parts.title,
    afterTitle: parts.afterTitle,
    end: parts.end,
    hostT: (key): string => key === 'dashboard.more-actions' ? 'More actions' : key,
    overlayRuntime,
  });

  pageHeader.setTheme(currentTheme);
}

function fillBody(name: FixturePage): void {
  const body = main.querySelector<HTMLElement>('.mndw-page-frame__body');

  if (body === null) {
    throw new Error('Page frame fixture body is missing');
  }

  if (name === 'loading' || name === 'error') {
    const notice = document.createElement('div');

    notice.className = 'page-frame-fixture__notice';

    notice.setAttribute('role', name === 'loading' ? 'status' : 'alert');

    notice.textContent = name === 'loading' ? 'Fixture page is loading' : 'Fixture page failed to load';

    body.replaceChildren(notice);

    return;
  }

  const content = document.createElement('section');
  const heading = document.createElement('h2');
  const text = document.createElement('p');

  content.className = 'page-frame-fixture__content';
  heading.textContent = 'Page content';
  text.textContent = 'Host title and actions stay visible above this content.';

  content.append(heading, text);
  body.replaceChildren(content);
}

async function configurePage(nextPage: FixturePage, focus = true): Promise<void> {
  pageContext?.clear();

  pageContext = undefined;

  pageHeader?.dispose();

  pageHeader = undefined;

  if (unmountPageFrame !== undefined) {
    await unmountPageFrame();

    unmountPageFrame = undefined;
  }

  const component = mount(
    PageFrame,
    {
      target: main,
      props: {
        title: pageTitle(nextPage),
        frame: nextPage !== 'bare',
        onHeader: createPageHeaderFromFrame,
      },
    },
  );

  unmountPageFrame = (): Promise<void> => unmount(component);

  await tick();
  fillBody(nextPage);

  if (nextPage === 'frame' || nextPage === 'bare' || nextPage === 'status' || nextPage === 'icon') {
    if (pageHeader === undefined) {
      throw new Error('Page frame header did not mount');
    }

    const createMount = pageHeader.createMount as (pluginName: string) => PageContextHost;

    pageContext = createMount(`fixture-${nextPage}`);

    if (nextPage === 'status') {
      const status = STATUSES[(new URLSearchParams(location.search).get('status') ?? 'short') as FixtureStatus];
      const slot = pageContext.useHeaderSlot('after-title');
      const badge = document.createElement('span');

      badge.className = `mndw-badge ${status.tone}`.trim();
      badge.textContent = status.text;

      if (status.tone === 'mndw-badge--plain') {
        badge.setAttribute('aria-hidden', 'true');
      } else {
        badge.setAttribute('role', 'status');
      }

      slot.append(badge);

      if (new URLSearchParams(location.search).has('actions')) {
        pageContext.setActions(actions);
      }

      if (status.reason !== '') {
        const reason = document.createElement('span');

        reason.className = 'page-frame-fixture__reason';
        reason.textContent = status.reason;

        slot.append(reason);
      }
    }

    // The round icon button of the Wi-Fi system page: no `.mndw-badge`, a button of the plugin's own.
    if (nextPage === 'icon') {
      const host = document.createElement('mws-extra-features-badge');
      const style = document.createElement('style');

      style.textContent = extraFeaturesBadgeStyles.replace(/:host/gu, 'mws-extra-features-badge');
      host.innerHTML =
        `<button type="button" class="extra-features-badge extra-features-badge--success" aria-label="Extra features active">
        <span class="extra-features-icon" aria-hidden="true">✓</span><span class="extra-features-text">Extra features active</span></button>`;

      pageContext.useHeaderSlot('after-title').append(style, host);

      if (new URLSearchParams(location.search).has('actions')) {
        pageContext.setActions(actions);
      }
    }

    if (nextPage === 'frame') {
      const badge = document.createElement('button');

      badge.type = 'button';
      badge.className = 'page-frame-fixture__badge';
      badge.textContent = 'Status: ready';

      pageContext.useHeaderSlot('after-title').append(badge);
      pageContext.setActions(actions);
    }
  }

  if (focus) {
    main.querySelector<HTMLElement>('.mndw-page-frame__title')?.focus({preventScroll: true});
  }
}

actions = [
  {
    id: 'refresh',
    icon: 'refresh-cw',
    label: 'Refresh',
    onClick: (): void => void configurePage('loading'),
  },
  {
    id: 'download',
    icon: 'download',
    label: 'Download log',
    showLabel: true,
    onClick: (): void => void configurePage('frame'),
  },
  {
    id: 'clear',
    label: 'Clear log',
    showLabel: true,
    danger: true,
    onClick: (): void => void configurePage('error'),
  },
];

function navigate(event: MouseEvent, nextPage: FixturePage): void {
  event.preventDefault();
  void configurePage(nextPage);
}

function setTheme(nextTheme: 'light' | 'dark'): void {
  currentTheme = nextTheme;
  document.documentElement.dataset.theme = nextTheme;

  pageHeader?.setTheme(nextTheme);
}

const names: readonly FixturePage[] = ['frame', 'bare', 'loading', 'error', 'status', 'icon'];
const labels: Record<FixturePage, string> = {
  frame: 'Frame fixture',
  bare: 'Bare fixture',
  loading: 'Loading fixture',
  error: 'Error fixture',
  status: 'Status fixture',
  icon: 'Icon fixture',
};

for (const name of names) {
  const link = document.createElement('a');

  link.href = `/${name}`;
  link.textContent = labels[name];

  link.addEventListener('click', (event) => navigate(event, name));
  sidebar.append(link);
}

for (const [label, selectedTheme] of [['Light theme', 'light'], ['Dark theme', 'dark']] as const) {
  const button = document.createElement('button');

  button.type = 'button';
  button.textContent = label;

  button.addEventListener('click', () => setTheme(selectedTheme));
  themeControls.append(button);
}

sidebar.append(themeControls);

const firstPage = new URLSearchParams(location.search).get('page');

void configurePage(names.find((name) => name === firstPage) ?? 'frame', false);
