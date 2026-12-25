import {HOST_PATHS} from '../router/host-routes.js';
import {type PageRouteDefinition, resolvePageRoute} from '../router/create-app-router.js';

/** The title `index.html` ships and the one shown before login or while the device name is unknown. */
export const DEFAULT_DOCUMENT_TITLE = 'mndw';

export interface DocumentTitleInput {
  readonly deviceName: string | undefined;
  readonly pathname: string;
  /** The page plugins as the sidebar lists them: name, label and route. */
  readonly pluginPages: ReadonlyArray<PageRouteDefinition & {readonly label: string}>;
  /** A page title set by the current page plugin context. */
  readonly pageTitleOverride?: {readonly pluginName: string; readonly title: string} | null;
  readonly translate: (key: string) => string;
}

function normalize(pathname: string): string {
  const withoutTrailingSlash = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;

  return withoutTrailingSlash.toLowerCase();
}

// Exactly the paths the router registers for host pages: a longer path matches no route and renders "not found".
const PACKAGE_PATHS: readonly string[] = [HOST_PATHS.packages, HOST_PATHS.packageServices];
const SETTINGS_PATHS: readonly string[] = [HOST_PATHS.settings, ...Object.values(HOST_PATHS.settingsTab)];

/** The page name the sidebar shows for a path; undefined on the dashboard, where the title is the device alone. */
function pageNameOf(input: DocumentTitleInput): string | undefined {
  const path = normalize(input.pathname);

  if (path === HOST_PATHS.dashboard || path === HOST_PATHS.login) {
    return undefined;
  }

  if (PACKAGE_PATHS.includes(path)) {
    return input.translate('nav.package-manager');
  }

  if (SETTINGS_PATHS.includes(path)) {
    return input.translate('nav.settings');
  }

  const plugin = resolvePageRoute(path, input.pluginPages);

  if (plugin !== null) {
    if (input.pageTitleOverride?.pluginName === plugin.name) {
      return input.pageTitleOverride.title;
    }

    return input.pluginPages.find((page) => page.name === plugin.name)?.label ?? plugin.name;
  }

  return input.translate('not-found.title');
}

/** "<Page> — <device name>", the device name alone on the dashboard, "mndw" while the device name is unknown. */
export function resolveDocumentTitle(input: DocumentTitleInput): string {
  const deviceName = input.deviceName?.trim();

  if (deviceName === undefined || deviceName === '') {
    return DEFAULT_DOCUMENT_TITLE;
  }

  const page = pageNameOf(input);

  return page === undefined ? deviceName : `${page} — ${deviceName}`;
}
