import {isDeepStrictEqual} from 'node:util';

import {type RepositoryIndex} from '@mndw/sdk-internal';

import {CliError} from '../errors.js';

type IndexPlugin = RepositoryIndex['plugins'][number];
type IndexVersion = IndexPlugin['versions'][number];

export interface PrunedVersion {
  readonly plugin: string;
  readonly version: string;
}

export interface PublishChange {
  readonly kind: 'repository' | 'key' | 'revoke' | 'add' | 'prune' | 'yank' | 'author' | 'metadata';
  readonly plugin: string;
  readonly version?: IndexVersion;
  readonly repositoryChanges?: readonly {
    readonly field: 'name' | 'homepage';
    readonly previous: string;
    readonly next: string;
  }[];
  readonly authorName?: string;
  readonly source?: string;
  readonly previousAuthor?: string;
  readonly nextAuthor?: string;
  readonly previousKeyId?: string;
  readonly nextKeyId?: string;
  readonly keyId?: string;
}

export interface PublishChangeContext {
  readonly previousKeyId?: string;
  readonly nextKeyId: string;
}

function versionKey(plugin: string, version: string): string {
  return `${plugin}\0${version}`;
}

function compareText(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function repositoryMetadataChange(previous: RepositoryIndex, next: RepositoryIndex): PublishChange | undefined {
  const repositoryChanges: NonNullable<PublishChange['repositoryChanges']>[number][] = [];

  if (previous.repository.name !== next.repository.name) {
    repositoryChanges.push({field: 'name', previous: previous.repository.name, next: next.repository.name});
  }

  if (previous.repository.homepage !== next.repository.homepage) {
    repositoryChanges.push({field: 'homepage', previous: previous.repository.homepage, next: next.repository.homepage});
  }

  return repositoryChanges.length === 0
    ? undefined
    : {kind: 'repository', plugin: 'repository', repositoryChanges};
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);

  if (leftNumeric && rightNumeric) {
    return Math.sign(Number(left) - Number(right));
  }

  if (leftNumeric !== rightNumeric) {
    return leftNumeric ? -1 : 1;
  }

  return compareText(left, right);
}

/** SemVer precedence; build metadata is ignored. */
export function compareRepositoryVersions(left: string, right: string): number {
  const [leftCore = '', leftPre] = (left.split('+')[0] ?? '').split(/-(.*)/s);
  const [rightCore = '', rightPre] = (right.split('+')[0] ?? '').split(/-(.*)/s);
  const leftParts = leftCore.split('.');
  const rightParts = rightCore.split('.');

  for (let position = 0; position < 3; position += 1) {
    const difference = Number(leftParts[position]) - Number(rightParts[position]);

    if (difference !== 0) {
      return Math.sign(difference);
    }
  }

  if (leftPre === undefined || rightPre === undefined) {
    return leftPre === rightPre ? 0 : leftPre === undefined ? 1 : -1;
  }

  const leftIds = leftPre.split('.');
  const rightIds = rightPre.split('.');

  for (let position = 0; position < Math.min(leftIds.length, rightIds.length); position += 1) {
    const difference = compareIdentifiers(leftIds[position] ?? '', rightIds[position] ?? '');

    if (difference !== 0) {
      return difference;
    }
  }

  return Math.sign(leftIds.length - rightIds.length);
}

export function pruneRepositoryVersions(index: RepositoryIndex, keepPerLevel: number): {
  readonly index: RepositoryIndex;
  readonly pruned: readonly PrunedVersion[];
} {
  const pruned: PrunedVersion[] = [];
  const plugins = index.plugins.map((plugin) => {
    const byLevel = new Map<string, IndexVersion[]>();

    for (const version of plugin.versions) {
      const versions = byLevel.get(version.mndw) ?? [];

      versions.push(version);
      byLevel.set(version.mndw, versions);
    }

    const kept = new Set<string>();

    for (const versions of byLevel.values()) {
      const available = versions.filter((version) => version.yanked === undefined);

      for (const version of versions) {
        if (version.yanked !== undefined) {
          kept.add(version.version);
        }
      }

      available.sort((left, right) => {
        return compareRepositoryVersions(right.version, left.version) || compareText(right.version, left.version);
      });

      for (const version of available.slice(0, keepPerLevel)) {
        kept.add(version.version);
      }

      for (const version of available.slice(keepPerLevel)) {
        pruned.push({plugin: plugin.name, version: version.version});
      }
    }

    const retained = plugin.versions.filter((version) => kept.has(version.version));

    retained.sort((left, right) => {
      return compareText(left.mndw, right.mndw)
        || compareRepositoryVersions(left.version, right.version)
        || compareText(left.version, right.version);
    });

    return {...plugin, versions: retained};
  }).filter((plugin) => plugin.versions.length > 0);

  pruned.sort((left, right) => compareText(left.plugin, right.plugin) || compareText(left.version, right.version));

  return {index: {...index, plugins}, pruned};
}

export function assertNewVersionsAreHigher(
  previous: RepositoryIndex | undefined,
  additions: readonly {readonly plugin: string; readonly version: IndexVersion}[],
): void {
  const existing = new Map<string, IndexVersion[]>();

  for (const plugin of previous?.plugins ?? []) {
    existing.set(plugin.name, [...plugin.versions]);
  }

  const groupedAdditions = new Map<string, IndexVersion[]>();

  for (const addition of additions) {
    const versions = groupedAdditions.get(addition.plugin) ?? [];

    if (versions.some((version) => version.version === addition.version.version)) {
      throw new CliError(`Duplicate version ${addition.plugin}@${addition.version.version}`);
    }

    versions.push(addition.version);
    groupedAdditions.set(addition.plugin, versions);
  }

  for (const [plugin, added] of groupedAdditions) {
    const known = existing.get(plugin) ?? [];

    for (const version of added) {
      if (known.some((current) => current.version === version.version)) {
        throw new CliError(`Version ${plugin}@${version.version} is already published`);
      }
    }

    const additionsByLevel = new Map<string, IndexVersion[]>();

    for (const version of added) {
      const versions = additionsByLevel.get(version.mndw) ?? [];

      versions.push(version);
      additionsByLevel.set(version.mndw, versions);
    }

    for (const [level, versions] of additionsByLevel) {
      const prior = known.filter((version) => version.mndw === level);
      let latest = prior.sort((left, right) => {
        return compareRepositoryVersions(right.version, left.version) || compareText(right.version, left.version);
      })[0]?.version;

      versions.sort((left, right) => {
        return compareRepositoryVersions(left.version, right.version) || compareText(left.version, right.version);
      });

      for (const version of versions) {
        if (latest !== undefined && compareRepositoryVersions(version.version, latest) <= 0) {
          throw new CliError(
            `Version ${plugin}@${version.version} is not higher than the latest ${level} version ${latest}`,
          );
        }

        latest = version.version;
      }
    }
  }
}

function withoutYanked(version: IndexVersion): Omit<IndexVersion, 'yanked'> {
  const {yanked: _yanked, ...unchanged} = version;

  return unchanged;
}

export function assertPublicationTransition(
  previous: RepositoryIndex | undefined,
  next: RepositoryIndex,
  pruned: readonly PrunedVersion[],
): void {
  const expectedSerial = (previous?.serial ?? 0) + 1;

  if (next.serial !== expectedSerial) {
    throw new CliError(`Repository serial must be ${expectedSerial}; found ${next.serial}`);
  }

  if (previous === undefined) {
    return;
  }

  const allowedPruned = new Set(pruned.map((item) => versionKey(item.plugin, item.version)));
  const nextPlugins = new Map(next.plugins.map((plugin) => [plugin.name, plugin]));

  for (const oldPlugin of previous.plugins) {
    const currentPlugin = nextPlugins.get(oldPlugin.name);

    if (currentPlugin === undefined) {
      if (oldPlugin.versions.some((version) => !allowedPruned.has(versionKey(oldPlugin.name, version.version)))) {
        throw new CliError(`Published plugin ${oldPlugin.name} was removed`);
      }

      continue;
    }

    if (currentPlugin.author.id !== oldPlugin.author.id) {
      throw new CliError(`Published author id for ${oldPlugin.name} cannot change`);
    }

    const currentVersions = new Map(currentPlugin.versions.map((version) => [version.version, version]));

    for (const oldVersion of oldPlugin.versions) {
      const currentVersion = currentVersions.get(oldVersion.version);

      if (currentVersion === undefined) {
        if (!allowedPruned.has(versionKey(oldPlugin.name, oldVersion.version))) {
          throw new CliError(`Published version ${oldPlugin.name}@${oldVersion.version} was removed`);
        }

        continue;
      }

      if (
        !isDeepStrictEqual(
          withoutYanked(oldVersion),
          withoutYanked(currentVersion),
        )
      ) {
        throw new CliError(`Published version ${oldPlugin.name}@${oldVersion.version} was changed`);
      }

      if (oldVersion.yanked !== undefined && !isDeepStrictEqual(oldVersion.yanked, currentVersion.yanked)) {
        throw new CliError(`Yank notice for ${oldPlugin.name}@${oldVersion.version} cannot be changed`);
      }
    }
  }

  for (const item of pruned) {
    const oldPlugin = previous.plugins.find((plugin) => plugin.name === item.plugin);
    const oldVersion = oldPlugin?.versions.find((version) => version.version === item.version);

    if (oldVersion === undefined) {
      throw new CliError(`Cannot prune unpublished version ${item.plugin}@${item.version}`);
    }
  }
}

function appendKeyChanges(
  changes: PublishChange[],
  previous: RepositoryIndex | undefined,
  next: RepositoryIndex,
  context: PublishChangeContext | undefined,
): void {
  if (
    previous !== undefined
    && context?.previousKeyId !== undefined
    && context.nextKeyId !== context.previousKeyId
  ) {
    changes.push({
      kind: 'key',
      plugin: 'repository',
      previousKeyId: context.previousKeyId,
      nextKeyId: context.nextKeyId,
    });
  }

  const previousRevokedKeys = new Set(previous?.revokedKeys ?? []);

  for (const keyId of next.revokedKeys) {
    if (!previousRevokedKeys.has(keyId)) {
      changes.push({kind: 'revoke', plugin: 'repository', keyId});
    }
  }
}

function appendPluginChanges(
  changes: PublishChange[],
  plugin: IndexPlugin,
  oldPlugin: IndexPlugin | undefined,
): void {
  if (oldPlugin !== undefined && oldPlugin.author.name !== plugin.author.name) {
    changes.push({
      kind: 'author',
      plugin: plugin.name,
      previousAuthor: oldPlugin.author.name,
      nextAuthor: plugin.author.name,
    });
  }

  if (oldPlugin !== undefined && (oldPlugin.source !== plugin.source || oldPlugin.license !== plugin.license)) {
    changes.push({
      kind: 'metadata',
      plugin: plugin.name,
      previousAuthor: `${oldPlugin.source} · ${oldPlugin.license}`,
      nextAuthor: `${plugin.source} · ${plugin.license}`,
    });
  }

  const oldVersions = new Map((oldPlugin?.versions ?? []).map((version) => [version.version, version]));

  for (const version of plugin.versions) {
    const oldVersion = oldVersions.get(version.version);

    if (oldVersion === undefined) {
      changes.push({
        kind: 'add',
        plugin: plugin.name,
        version,
        authorName: plugin.author.name,
        source: plugin.source,
      });
    } else if (oldVersion.yanked === undefined && version.yanked !== undefined) {
      changes.push({kind: 'yank', plugin: plugin.name, version});
    }
  }
}

function appendPrunedChanges(
  changes: PublishChange[],
  previous: RepositoryIndex | undefined,
  next: RepositoryIndex,
): void {
  for (const plugin of previous?.plugins ?? []) {
    const nextPlugin = next.plugins.find((current) => current.name === plugin.name);

    for (const version of plugin.versions) {
      if (nextPlugin?.versions.some((current) => current.version === version.version) !== true) {
        changes.push({kind: 'prune', plugin: plugin.name, version});
      }
    }
  }
}

export function buildPublishChanges(
  previous: RepositoryIndex | undefined,
  next: RepositoryIndex,
  context?: PublishChangeContext,
): PublishChange[] {
  const changes: PublishChange[] = [];
  const previousPlugins = new Map((previous?.plugins ?? []).map((plugin) => [plugin.name, plugin]));
  const repositoryChange = previous === undefined ? undefined : repositoryMetadataChange(previous, next);

  if (repositoryChange !== undefined) {
    changes.push(repositoryChange);
  }

  appendKeyChanges(changes, previous, next, context);

  for (const plugin of next.plugins) {
    appendPluginChanges(changes, plugin, previousPlugins.get(plugin.name));
  }

  appendPrunedChanges(changes, previous, next);

  return changes.sort((left, right) => {
    const order: Record<PublishChange['kind'], number> = {
      repository: 0,
      key: 1,
      revoke: 2,
      add: 3,
      author: 4,
      metadata: 5,
      yank: 6,
      prune: 7,
    };

    return order[left.kind] - order[right.kind]
      || compareText(left.plugin, right.plugin)
      || compareText(left.keyId ?? '', right.keyId ?? '')
      || compareText(left.version?.version ?? '', right.version?.version ?? '');
  });
}

export function formatPublishChanges(changes: readonly PublishChange[]): string {
  if (changes.length === 0) {
    return 'No plugin content changes';
  }

  return changes.map((change) => {
    if (change.kind === 'repository') {
      return `~ repository ${
        (change.repositoryChanges ?? [])
          .map((item) => `${item.field}: ${item.previous} → ${item.next}`)
          .join('; ')
      }`;
    }

    if (change.kind === 'key') {
      return `~ signing key: ${change.previousKeyId ?? ''} → ${change.nextKeyId ?? ''}`;
    }

    if (change.kind === 'revoke') {
      return `! revoke key ${change.keyId ?? ''}`;
    }

    if (change.kind === 'author') {
      return `~ ${change.plugin} author: ${change.previousAuthor ?? ''} → ${change.nextAuthor ?? ''}`;
    }

    if (change.kind === 'metadata') {
      return `~ ${change.plugin} source/license: ${change.previousAuthor ?? ''} → ${change.nextAuthor ?? ''}`;
    }

    const version = change.version;

    if (change.kind === 'prune') {
      return `- ${change.plugin} ${version?.version ?? ''} pruned`;
    }

    if (change.kind === 'yank') {
      return `! ${change.plugin} ${version?.version ?? ''} yanked: ${version?.yanked?.reason ?? ''}`;
    }

    if (version === undefined) {
      return `+ ${change.plugin}`;
    }

    const archives = Object.entries(version.archives)
      .filter((entry) => entry[1] !== undefined)
      .map(([target, archive]) => `${target} ${archive?.size ?? 0} bytes sha256 ${archive?.sha256 ?? ''}`)
      .join('\n    ');
    const rawCapabilities = version.manifest.capabilities;
    const capabilities = Array.isArray(rawCapabilities)
      ? rawCapabilities.filter((capability): capability is string => typeof capability === 'string')
      : [];
    const capabilityText = capabilities.length === 0 ? 'none' : capabilities.join(', ');

    return `+ ${change.plugin} ${version.version}  author: ${change.authorName ?? ''}  source: ${change.source ?? ''}\n`
      + `    mndw ${version.mndw}; capabilities ${capabilityText}; source commit ${version.sourceCommit}; archives:\n`
      + `    ${archives}`;
  }).join('\n');
}
