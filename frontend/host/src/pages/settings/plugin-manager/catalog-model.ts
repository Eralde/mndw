import type {RepositoryCatalogPlugin} from '../../../services/repository-schema.js';
import {matchesQuery} from './plugin-filter.js';

const KEY = 'settings.plugin-manager.catalog';

/** A message the view translates: the model stays free of the interface language. */
export interface CatalogMessage {
  key: string;
  values?: Record<string, unknown>;
}

export interface CatalogRowModel {
  plugin: RepositoryCatalogPlugin;
  label: string;
  description: string | undefined;
  /** `installed` shows a word and no button; `disabled` shows the button off, next to its reason. */
  action: 'install' | 'installed' | 'disabled';
  actionLabel: CatalogMessage;
  /** Why the button is off, or what to know before using it. */
  note: CatalogMessage | undefined;
  noteTone: 'muted' | 'warning';
}

/**
 * What the catalog says about a plugin and the approval dialog does not know: the dialog shows it when the install
 * came from the catalog, so a person reads it at the moment of deciding, not while choosing.
 */
export interface CatalogDetails {
  version: string;
  /** Bytes of the archive for this device; absent when the catalog has none. */
  size: number | undefined;
  license: string;
  /** The plugin's source address, kept only when it is a plain `https` link. */
  sourceHref: string | undefined;
}

function textsFor(plugin: RepositoryCatalogPlugin, locale: string): {label: string; description: string | undefined} {
  const text = plugin.texts[locale] ?? plugin.texts.en ?? Object.values(plugin.texts)[0];

  return {label: text?.label ?? plugin.name, description: text?.description};
}

/** The plugin's name in the language the interface speaks now, for a message that is not a row of the dialog. */
export function catalogLabel(plugin: RepositoryCatalogPlugin, locale: string): string {
  return textsFor(plugin, locale).label;
}

type ActionFields = Pick<CatalogRowModel, 'action' | 'actionLabel' | 'note' | 'noteTone'>;

/**
 * What a row says for a plugin that is installed but waits for the person's first approval: it is not running, so
 * the row does not say "Installed", and an install of the same name would be refused as a duplicate.
 */
const WAITING_FOR_APPROVAL: CatalogMessage = {key: 'settings.plugin-manager.runtime-state-not-approved'};

function actionFor(plugin: RepositoryCatalogPlugin, waiting: ReadonlySet<string>): ActionFields {
  const install: CatalogMessage = {key: `${KEY}.install`};
  const disabled = (reason: CatalogMessage): ActionFields => ({
    action: 'disabled',
    actionLabel: install,
    note: reason,
    noteTone: 'muted',
  });

  if (plugin.installState === 'builtin') {
    return disabled({key: `${KEY}.reason-builtin`});
  }

  if (waiting.has(plugin.name)) {
    return {action: 'installed', actionLabel: WAITING_FOR_APPROVAL, note: undefined, noteTone: 'muted'};
  }

  if (plugin.installState === 'installed' && !plugin.updateAvailable) {
    return {action: 'installed', actionLabel: {key: `${KEY}.installed`}, note: undefined, noteTone: 'muted'};
  }

  if (plugin.compatibility === 'needs-newer-mndw') {
    return disabled({key: `${KEY}.reason-needs-newer`, values: {level: plugin.mndw}});
  }

  if (plugin.compatibility === 'no-archive-for-this-device') {
    return disabled({key: `${KEY}.reason-no-archive`});
  }

  const olderBuild: CatalogMessage | undefined = plugin.compatibility === 'built-for-older-mndw'
    ? {key: `${KEY}.warning-older-build`, values: {level: plugin.mndw}}
    : undefined;

  if (plugin.installState === 'installed') {
    return {
      action: 'install',
      actionLabel: {key: 'settings.plugin-manager.update-to', values: {version: plugin.version}},
      note: olderBuild,
      noteTone: 'warning',
    };
  }

  // The daemon decides the state: `other-repository` is a plugin from a repository whose key is not configured now.
  // Like a plugin from a file, it is replaced through the update review, and its data stays.
  if (plugin.installState === 'installed-from-file') {
    return {
      action: 'install',
      actionLabel: {key: `${KEY}.replace-from-file`},
      note: olderBuild ?? {key: `${KEY}.note-from-file`},
      noteTone: olderBuild === undefined ? 'muted' : 'warning',
    };
  }

  if (plugin.installState === 'other-repository') {
    return {
      action: 'install',
      actionLabel: {key: `${KEY}.replace-from-other-repository`},
      note: olderBuild ?? {key: `${KEY}.note-other-repository`},
      noteTone: olderBuild === undefined ? 'muted' : 'warning',
    };
  }

  return {action: 'install', actionLabel: install, note: olderBuild, noteTone: 'warning'};
}

function httpsHref(value: string): string | undefined {
  try {
    return new URL(value).protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function catalogDetails(plugin: RepositoryCatalogPlugin): CatalogDetails {
  return {
    version: plugin.version,
    size: plugin.archive?.size,
    license: plugin.license,
    sourceHref: httpsHref(plugin.source),
  };
}

/** One catalog row as the view draws it, for the interface language `locale`. */
export function catalogRowModel(
  plugin: RepositoryCatalogPlugin,
  locale: string,
  waiting: ReadonlySet<string> = new Set(),
): CatalogRowModel {
  const {label, description} = textsFor(plugin, locale);

  return {
    plugin,
    label,
    description,
    ...actionFor(plugin, waiting),
  };
}

/** What a person can do with a row: what can be installed first, then what is there already, then what cannot. */
function groupOf(row: CatalogRowModel): number {
  return row.action === 'install' ? 0 : row.action === 'installed' ? 1 : 2;
}

/**
 * The rows that match the search, by label, description, name and author, in the order the dialog draws them: the
 * plugins that can be installed, then those that are installed, then those that do not fit this device, each group in
 * the catalog's own order. `waiting` names the plugins that wait for their first approval.
 */
export function catalogRows(
  plugins: readonly RepositoryCatalogPlugin[],
  locale: string,
  query: string,
  waiting: ReadonlySet<string> = new Set(),
): CatalogRowModel[] {
  return plugins
    .map((plugin) => catalogRowModel(plugin, locale, waiting))
    .filter((row) =>
      matchesQuery(
        {
          id: row.plugin.name,
          label: `${row.label} ${row.plugin.author.name}`,
          description: row.description,
        },
        query,
      )
    )
    // `sort` is stable, so the catalog's order holds inside a group.
    .sort((left, right) => groupOf(left) - groupOf(right));
}
