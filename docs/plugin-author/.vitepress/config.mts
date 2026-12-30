import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {type DefaultTheme, type UserConfig, defineConfig} from 'vitepress';
import type MarkdownIt from 'markdown-it';
import {svelte} from '@sveltejs/vite-plugin-svelte';

import {mermaidFence} from './mermaid-fence.js';
import {uiDemoFence} from './ui-demo-fence.js';
import {UI_CATALOG_GROUPS} from './ui-catalog.js';

const typedocSidebarPath = resolve(import.meta.dirname, '../api/typedoc-sidebar.json');
const hostRoot = resolve(import.meta.dirname, '../../../frontend/host');
const apiSidebar = existsSync(typedocSidebarPath)
  ? (JSON.parse(readFileSync(typedocSidebarPath, 'utf8')) as DefaultTheme.SidebarItem[])
  : [];

// VitePress is typed against its own copy of Vite 5 while the workspace and the Svelte plugin are on Vite 6, so the
// plugin type is taken from VitePress.
type VitePlugin = NonNullable<NonNullable<UserConfig['vite']>['plugins']>[number];

// CHANGELOG links to author pages by repository path so they work on GitHub; point them at site routes here.
function repositoryDocLinks(markdown: Pick<MarkdownIt, 'renderer'>): void {
  const originalLinkOpen = markdown.renderer.rules.link_open;

  markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    const match = /^(?:\.\/)?docs\/plugin-author\/([^#]+)\.md(#.*)?$/.exec(token?.attrGet('href') ?? '');

    if (match !== null) {
      token?.attrSet('href', `/${match[1]}${match[2] ?? ''}`);
    }

    return originalLinkOpen?.(tokens, index, options, env, renderer) ?? renderer.renderToken(tokens, index, options);
  };
}

const BASE = '/mndw/';

export default defineConfig({
  title: 'mndw',
  description: 'Modular web UI for Keenetic/Netcraze routers.',
  lang: 'en-US',
  base: BASE,
  head: [
    // VitePress prefixes the base for its own links, not for the ones in `head`.
    ['link', {rel: 'icon', href: `${BASE}favicon.ico`, sizes: '32x32'}],
    ['link', {rel: 'icon', href: `${BASE}favicon.svg`, type: 'image/svg+xml'}],
    ['link', {rel: 'apple-touch-icon', href: `${BASE}apple-touch-icon.png`}],
    [
      'script',
      {},
      `(() => {
  let appearance = 'auto';
  try {
    appearance = localStorage.getItem('vitepress-theme-appearance') || 'auto';
  } catch {
    // Keep the system appearance when local storage is unavailable.
  }
  const isDark = appearance === 'auto'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : appearance === 'dark';
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
})();`,
    ],
  ],
  vue: {
    template: {
      compilerOptions: {
        isCustomElement: (tag) => tag.startsWith('mndw-'),
      },
    },
  },
  markdown: {
    // The default GitHub themes put orange and gray text on the code background below 4.5:1.
    theme: {light: 'github-light-high-contrast', dark: 'github-dark-high-contrast'},
    config: (markdown) => {
      uiDemoFence(markdown);
      mermaidFence(markdown);
      repositoryDocLinks(markdown);
    },
  },
  vite: {
    plugins: [
      svelte({
        configFile: resolve(hostRoot, 'svelte.config.js'),
        include: [resolve(hostRoot, 'src/**/*.svelte'), resolve(hostRoot, 'src/**/*.svelte.ts')],
        preprocess: [],
      }) as VitePlugin,
    ],
    resolve: {
      alias: [
        {
          find: /^.*\/VPNavBarHamburger\.vue$/,
          replacement: fileURLToPath(new URL('./theme/components/SidebarToggle.vue', import.meta.url)),
        },
      ],
    },
  },
  themeConfig: {
    // The logo carries the word, so the site title next to it would say `mndw` twice.
    logo: {light: '/logo.svg', dark: '/logo-dark.svg', alt: 'mndw'},
    siteTitle: false,
    nav: [],
    sidebar: {
      '/api/': [{text: '← Documentation', link: '/'}, ...apiSidebar],
      '/': [
        {
          text: 'Start',
          items: [
            {text: 'What is mndw', link: '/'},
            {text: 'Install on the router', link: '/install'},
          ],
        },
        {
          text: 'First plugin',
          items: [
            {text: 'Project setup', link: '/guides/project-setup'},
            {text: 'Windows', link: '/guides/windows'},
            {text: 'Hello widget', link: '/tutorials/hello-widget'},
            {text: 'Device name (RCI)', link: '/tutorials/rci-device-name-widget'},
          ],
        },
        {
          text: 'Plugin basics',
          items: [
            {text: 'Plugin anatomy', link: '/guides/plugin-anatomy'},
            {text: 'Manifest', link: '/guides/manifest'},
            {text: 'Local development', link: '/guides/local-development'},
            {text: 'Validation and packaging', link: '/guides/validation-and-packaging'},
            {text: 'Content security policy', link: '/guides/content-security-policy'},
          ],
        },
        {
          text: 'Frontend',
          collapsed: false,
          items: [
            {text: 'Frontend lifecycle', link: '/guides/frontend-lifecycle'},
            {text: 'Tile header and fit height', link: '/guides/tile-header'},
            {text: 'Tile size', link: '/guides/tile-size'},
            {text: 'Page header', link: '/guides/page-header'},
            {text: 'Asking before leaving a page', link: '/guides/leaving-a-page'},
            {text: 'Styling and UI', link: '/guides/styling-and-ui'},
            {text: 'RCI API', link: '/guides/rci-api'},
            {text: 'History', link: '/guides/history'},
            {text: 'Network interfaces', link: '/guides/interfaces'},
            {text: 'Connection policies', link: '/guides/connection-policies'},
            {text: 'Clients', link: '/guides/clients'},
            {text: 'Mesh nodes', link: '/guides/mws'},
            {text: 'RxJS for plugin authors', link: '/guides/rxjs'},
            {text: 'Async shapes in the context', link: '/guides/ctx-async'},
          ],
        },
        {
          text: 'UI components',
          collapsed: true,
          items: [
            {text: 'Overview', link: '/ui/'},
            {text: 'With Svelte, Vue, Angular', link: '/guides/ui-components'},
            ...UI_CATALOG_GROUPS.map((group) => ({
              text: group.title,
              items: group.entries.map((entry) => ({text: entry.sidebarTitle, link: `/ui/${entry.slug}`})),
            })),
          ],
        },
        {
          text: 'Backends',
          collapsed: false,
          items: [
            {text: 'Choose a backend', link: '/guides/backends'},
            {text: 'Shell backend', link: '/guides/shell-backend'},
            {text: 'Lua backend', link: '/guides/lua-backend'},
            {text: 'Lua host API', link: '/reference/host-api'},
            {text: 'Events', link: '/reference/events'},
            {text: 'Go service backend', link: '/guides/service-backend'},
            {text: 'Nim backend', link: '/guides/nim-backend'},
            {text: 'C and C++ backend', link: '/guides/cpp-backend'},
            {text: 'Backend logs', link: '/guides/backend-logs'},
            {text: 'Removal script', link: '/guides/removal-script'},
          ],
        },
        {
          text: 'Reference',
          items: [
            {text: 'CLI commands', link: '/reference/cli'},
            {text: 'SDK API', link: '/api/'},
            {text: 'Changelog', link: '/changes'},
          ],
        },
        {
          text: 'Upgrading',
          collapsed: true,
          items: [
            {text: 'Upgrading 0.8 → 0.9', link: '/guides/upgrading-to-0-9'},
            {text: 'Upgrading 0.7 → 0.8', link: '/guides/upgrading-to-0-8'},
            {text: 'Upgrading 0.6 → 0.7', link: '/guides/upgrading-to-0-7'},
            {text: 'Upgrading 0.5 → 0.6', link: '/guides/upgrading-to-0-6'},
            {text: 'Upgrading 0.4 → 0.5', link: '/guides/upgrading-to-0-5'},
            {text: 'Upgrading 0.3 → 0.4', link: '/guides/upgrading-to-0-4'},
            {text: 'Upgrading 0.2 → 0.3', link: '/guides/upgrading-to-0-3'},
            {text: 'Upgrading 0.1 → 0.2', link: '/guides/upgrading-to-0-2'},
          ],
        },
      ],
    },
    search: {provider: 'local'},
    socialLinks: [{icon: 'github', link: 'https://github.com/Eralde/mndw'}],
    editLink: {
      pattern: 'https://github.com/Eralde/mndw/edit/master/docs/plugin-author/:path',
      text: 'Edit this page on GitHub',
    },
    footer: {
      message: 'Built from the mndw repository documentation.',
    },
  },
});
