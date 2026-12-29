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
  /** An archive for one target means a backend program comes with the plugin. */
  hasBackend: boolean;
  /** The plugin's source address, kept only when it is a plain `https` link. */
  sourceHref: string | undefined;
}

function textsFor(plugin: RepositoryCatalogPlugin, locale: string): {label: string; description: string | undefined} {
  const text = plugin.texts[locale] ?? plugin.texts.en ?? Object.values(plugin.texts)[0];

  return {label: text?.label ?? plugin.name, description: text?.description};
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
    hasBackend: plugin.archive !== null && plugin.archive.target !== 'any',
    sourceHref: httpsHref(plugin.source),
  };
}

/** The rows that match the search, by label, description, name and author. `waiting` names the plugins that wait for their first approval. */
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
          enabled: true,
          attention: false,
        },
        query,
      )
    );
}
