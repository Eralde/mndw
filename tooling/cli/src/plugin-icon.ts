import {existsSync, lstatSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';

import {type PluginManifestOutput, compatibilityLevelOf} from '@mndw/sdk-internal';
import {type SvgIconRefusal, checkSvgIcon} from '@mndw/sdk-internal/svg-icon-check';

import {CliError, errorMessage} from './errors.js';
import {resolveSdkVersion} from './lock.js';

/** A plugin's icon file as `mndw pack` stages it: at the path the manifest names, with the bytes that were checked. */
export interface PluginIconAsset {
  readonly rel: string;
  readonly contents: Buffer;
}

// Each sentence finishes "Icon <path> ...": it says what the file does wrong and what to do about it.
const REFUSAL_SENTENCES: Readonly<Record<SvgIconRefusal, string>> = {
  'too-large': 'is larger than 8192 bytes. Simplify the drawing, or remove what it does not need.',
  'not-utf8': 'is not UTF-8 text. Save the file again as UTF-8.',
  'not-xml': 'is not valid XML. Fix the syntax error.',
  'not-svg': 'does not start with an <svg> element in the SVG namespace (xmlns="http://www.w3.org/2000/svg").',
  'doctype': 'has a DOCTYPE or an entity declaration. Remove it.',
  'processing-instruction':
    'has a processing instruction, for example <?xml-stylesheet?>. Remove it (an <?xml version="1.0"?> line at the very start is fine).',
  'element-not-allowed':
    'has an element an icon cannot use, for example <style>, <script>, <use>, <image> or <text>. Draw it with paths and shapes only (convert text to outlines).',
  'event-attribute': 'has an event attribute such as onclick. Remove it.',
  'external-reference':
    'has a value the check refuses: a link to something outside the file (a url() to another file, javascript:, @import), var(), or an editor attribute with text in parentheses, such as inkscape:version. Refer to ids inside the file only, as in url(#id). In Inkscape, save as Plain SVG.',
  'foreign-attribute':
    'has an attribute from another XML namespace, as editors such as Inkscape add. Remove it. In Inkscape, save as Plain SVG.',
  'attribute-not-allowed':
    'has an attribute an icon cannot use, for example style, class, filter, data-name, role or aria-label. Use plain attributes such as fill and stroke instead of style, and remove the others. In Illustrator, export with "Presentation Attributes".',
  'no-viewbox': 'needs a viewBox of four numbers with a positive width and height, for example viewBox="0 0 24 24".',
  'too-deep': 'has elements nested more than 32 levels deep. Flatten the groups.',
  'too-many-elements': 'has more than 512 elements. Merge paths or simplify the drawing.',
  'nested-reference':
    'has a mask or a clip path that uses another mask or clip path inside a definition. Remove the inner one.',
  'unsafe-markup': 'has a comment, a CDATA section or markup inside <title> or <desc> that is not accepted. Remove it.',
};

const iconName = (path: string): string => `Icon "${path}"`;

const inside = (directory: string, target: string): boolean => {
  const path = relative(directory, target);

  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/** The sentence for the reason a check refused an icon file, for a message about the file at `path`. */
export const iconRefusalSentence = (path: string, reason: SvgIconRefusal): string => {
  return `${iconName(path)} (the "icon" of manifest.json) ${REFUSAL_SENTENCES[reason]}`;
};

/**
 * Reads the icon file a manifest names and checks the bytes, so that an archive built from it is not refused by the
 * device. Returns nothing for a manifest without an icon. Throws a `CliError` that says what is wrong with the file.
 */
export const readPluginIcon = (pluginDir: string, manifest: PluginManifestOutput): PluginIconAsset | undefined => {
  const rel = manifest.icon;

  if (rel === undefined) {
    return undefined;
  }

  const directory = resolve(pluginDir);
  const source = resolve(directory, rel);
  const named = `${iconName(rel)} (the "icon" of manifest.json)`;
  const segments = rel.split('/');
  let real: string;

  // `mndw zip` leaves out every name that starts with a dot, and the device then finds no icon in the archive.
  if (segments.some((segment) => segment.startsWith('.'))) {
    throw new CliError(
      `${named} is in a hidden file or folder, and "mndw zip" leaves those out. `
        + 'Move it to a path without a leading dot, for example assets/icon.svg.',
    );
  }

  // `mndw pack` replaces `dist/` with the build, which would delete the author's file.
  if (segments[0] === 'dist') {
    throw new CliError(
      `${named} is inside dist/, which "mndw pack" replaces with the build. `
        + 'Move it to another folder, for example assets/icon.svg.',
    );
  }

  try {
    real = realpathSync(source);
  } catch {
    throw new CliError(
      `${named} is missing: there is no file ${source}. Add the file, or remove "icon" from manifest.json.`,
    );
  }

  // A link that leaves the plugin folder would stage a file from somewhere else, so it is refused like a folder.
  if (!inside(realpathSync(directory), real) || !lstatSync(real).isFile()) {
    throw new CliError(
      `${named} is not a file inside the plugin folder. Point "icon" at an SVG file in ${directory}.`,
    );
  }

  let contents: Buffer;

  try {
    contents = readFileSync(real);
  } catch (error) {
    throw new CliError(`${named} cannot be read: ${errorMessage(error)}. Check the file permissions.`);
  }

  // The scanner decides; Node has no browser parser, and the host runs its own last gate when it draws the icon.
  const check = checkSvgIcon(contents);

  if (!check.accepted) {
    throw new CliError(iconRefusalSentence(rel, check.reason));
  }

  return {rel, contents};
};

/** True when a manifest level (`0.8`, `0.9`, `1`, as `compatibilityLevelOf` gives it) has the `icon` field: 0.9 or newer. */
export const levelHasIcon = (level: string): boolean => {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(level);

  if (match === null) {
    return true;
  }

  return Number(match[1]) > 0 || Number(match[2] ?? 0) >= 9;
};

// A plugin linked to the SDK of its own workspace is built together with the host that ships it, so the version of that
// SDK is the host's own and says nothing about older devices. This holds for the built-in plugins. A workspace link
// resolves to a folder outside any `node_modules`; an installed package always sits inside one.
const takesSdkFromWorkspace = (pluginDir: string): boolean => {
  let directory = resolve(pluginDir);

  for (;;) {
    const installed = join(directory, 'node_modules', '@mndw', 'sdk');

    if (existsSync(join(installed, 'package.json'))) {
      const segments = realpathSync(installed).split(sep);

      return !segments.includes('node_modules');
    }

    const parent = dirname(directory);

    if (parent === directory) {
      return false;
    }

    directory = parent;
  }
};

/**
 * Warnings about the icon that do not stop `validate` or `pack`: the SDK of the project is older than 0.9, so a device
 * with mndw 0.8 or older would refuse the manifest (and a repository entry for it is refused).
 */
export const iconSdkWarnings = (pluginDir: string, manifest: PluginManifestOutput): string[] => {
  if (manifest.icon === undefined || takesSdkFromWorkspace(pluginDir)) {
    return [];
  }

  let sdkVersion: string;

  try {
    sdkVersion = resolveSdkVersion(pluginDir);
  } catch {
    return [];
  }

  const level = compatibilityLevelOf(sdkVersion);

  if (level === null || levelHasIcon(level)) {
    return [];
  }

  return [
    `manifest.json names an icon, but this project builds with @mndw/sdk ${sdkVersion}. mndw 0.8 and older refuse a `
    + 'manifest with "icon". Raise @mndw/sdk to 0.9 or newer before you publish.',
  ];
};

/**
 * What `mndw dev` says about the icon: the same problems as `validate`, as warnings, because the development host
 * draws the plugin anyway (with the generic glyph) and a session must not stop for a picture.
 */
export const iconDevWarnings = (pluginDir: string, manifest: PluginManifestOutput): string[] => {
  try {
    readPluginIcon(pluginDir, manifest);
  } catch (error) {
    if (error instanceof CliError) {
      return [`${error.message} The host shows the generic puzzle glyph until it is fixed.`];
    }

    throw error;
  }

  return iconSdkWarnings(pluginDir, manifest);
};
