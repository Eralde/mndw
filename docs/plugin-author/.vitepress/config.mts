import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vitepress';
import {svelte} from '@sveltejs/vite-plugin-svelte';

import {mermaidFence} from './mermaid-fence.js';
import {uiDemoFence} from './ui-demo-fence.js';
import {UI_CATALOG_GROUPS} from './ui-catalog.js';

const typedocSidebarPath = resolve(import.meta.dirname, '../api/typedoc-sidebar.json');
const hostRoot = resolve(import.meta.dirname, '../../../frontend/host');
const apiSidebar = existsSync(typedocSidebarPath)
  ? (JSON.parse(readFileSync(typedocSidebarPath, 'utf8')) as unknown[])
  : [];

export default defineConfig({
  title: 'mndw',
  description: 'Modular web UI for Keenetic/Netcraze routers.',
  lang: 'en-US',
  base: '/mndw/',
  head: [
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
    config: (markdown) => {
      uiDemoFence(markdown);
      mermaidFence(markdown);
    },
  },
  vite: {
    plugins: [
      svelte({
        configFile: resolve(hostRoot, 'svelte.config.js'),
        include: [resolve(hostRoot, 'src/**/*.svelte'), resolve(hostRoot, 'src/**/*.svelte.ts')],
        preprocess: [],
      }),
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
    nav: [],
    sidebar: {
      '/api/': [{text: '← Documentation', link: '/'}, ...apiSidebar],
      '/': [
        {
          text: 'Overview',
          items: [
            {text: 'What is mndw', link: '/'},
            {text: 'Install on the router', link: '/install'},
          ],
        },
        {
          text: 'Plugins: getting started',
          items: [
            {text: 'Project setup', link: '/guides/project-setup'},
            {text: 'Windows', link: '/guides/windows'},
            {text: 'Hello Widget', link: '/tutorials/hello-widget'},
            {text: 'Device name (RCI)', link: '/tutorials/rci-device-name-widget'},
          ],
        },
        {
          text: 'Guides',
          items: [
            {text: 'Plugin anatomy', link: '/guides/plugin-anatomy'},
            {text: 'Manifest', link: '/guides/manifest'},
            {text: 'Frontend lifecycle', link: '/guides/frontend-lifecycle'},
            {text: 'RxJS for plugin authors', link: '/guides/rxjs'},
            {text: 'Styling and UI', link: '/guides/styling-and-ui'},
            {text: 'Shared UI components', link: '/guides/ui-components'},
            {text: 'Service backend (Go)', link: '/guides/service-backend'},
            {text: 'Shell backend', link: '/guides/shell-backend'},
            {text: 'C++ backend', link: '/guides/cpp-backend'},
            {text: 'Lua backend', link: '/guides/lua-backend'},
            {text: 'Nim backend', link: '/guides/nim-backend'},
            {text: 'Backend logs', link: '/guides/backend-logs'},
            {text: 'RCI API', link: '/guides/rci-api'},
            {text: 'Local development', link: '/guides/local-development'},
            {text: 'Validation and packaging', link: '/guides/validation-and-packaging'},
            {text: 'Upgrading to 0.2', link: '/guides/upgrading-to-0-2'},
            {text: 'Upgrading to 0.3', link: '/guides/upgrading-to-0-3'},
            {text: 'Upgrading to 0.4', link: '/guides/upgrading-to-0-4'},
            {text: 'Upgrading to 0.5', link: '/guides/upgrading-to-0-5'},
            {text: 'Upgrading to 0.6', link: '/guides/upgrading-to-0-6'},
          ],
        },
        {
          text: 'UI components',
          collapsed: false,
          items: [
            {text: 'Overview', link: '/ui/'},
            ...UI_CATALOG_GROUPS.map((group) => ({
              text: group.title,
              items: group.entries.map((entry) => ({text: entry.sidebarTitle, link: `/ui/${entry.slug}`})),
            })),
          ],
        },
        {
          text: 'Reference',
          items: [
            {text: 'CLI commands', link: '/reference/cli'},
            {text: 'Host API', link: '/reference/host-api'},
            {text: 'SDK API', link: '/api/'},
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
