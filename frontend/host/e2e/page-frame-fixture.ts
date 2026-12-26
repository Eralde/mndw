import '@mndw/sdk/tokens.css';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import '@mndw/ui/styles.css';
import type {PageAction} from '@mndw/sdk';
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

type FixturePage = 'frame' | 'bare' | 'loading' | 'error';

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

  if (nextPage === 'frame' || nextPage === 'bare') {
    if (pageHeader === undefined) {
      throw new Error('Page frame header did not mount');
    }

    const createMount = pageHeader.createMount as (pluginName: string) => PageContextHost;

    pageContext = createMount(`fixture-${nextPage}`);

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

const names: readonly FixturePage[] = ['frame', 'bare', 'loading', 'error'];
const labels: Record<FixturePage, string> = {
  frame: 'Frame fixture',
  bare: 'Bare fixture',
  loading: 'Loading fixture',
  error: 'Error fixture',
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
void configurePage('frame', false);
