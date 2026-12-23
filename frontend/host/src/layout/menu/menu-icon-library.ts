import {z} from 'zod';
import {MENU_LIMITS, MENU_UPLOAD_ICON_PREFIX} from './menu-layout.js';

/** One icon of the device library, as `GET /api/mgmt/menu/icons` lists it. */
export interface UploadedMenuIcon {
  /** First 12 hex characters of SHA-256 of the SVG bytes. */
  id: string;
  name: string;
  svg: string;
}

const ICON_ID_PATTERN = /^[0-9a-f]{12}$/u;

export const uploadedMenuIconSchema: z.ZodType<UploadedMenuIcon> = z.strictObject({
  id: z.string().regex(ICON_ID_PATTERN),
  name: z.string().min(1),
  svg: z.string().min(1),
});

/** `GET /api/mgmt/menu/icons`. */
export const menuIconListSchema = z.strictObject({icons: z.array(uploadedMenuIconSchema)});

/** `POST /api/mgmt/menu/icons`, both for a new icon and for one the library held already. */
export const menuIconCreatedSchema = z.strictObject({icon: uploadedMenuIconSchema});

/** The reference a group stores for an uploaded icon. */
export const uploadIconRef = (id: string): string => `${MENU_UPLOAD_ICON_PREFIX}${id}`;

export type IconNameProblem = 'not-svg-file' | 'name-too-long' | 'name-invalid';

export type IconNameCheck = {ok: true; name: string} | {ok: false; problem: IconNameProblem};

const SVG_EXTENSION = /\.svg$/iu;
const SVG_MIME_TYPE = 'image/svg+xml';
const CONTROL_CHARACTERS = /\p{Cc}/gu;
// JSON carries a lone surrogate as an escape, and the daemon reads it as U+FFFD, which it refuses.
const LONE_SURROGATE = /\p{Cs}/u;
// The daemon refuses these (it never cleans a name): U+FFFD, the line and paragraph separators and the direction
// controls.
const FORBIDDEN_CHARACTERS = /[\uFFFD\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
// A name needs one character outside the format, separator and mark categories; U+200C and U+200D are format
// characters, so they are allowed but do not count.
const VISIBLE_CHARACTER = /[^\p{Cf}\p{Z}\p{M}]/u;

/**
 * The icon name for a picked file: its name without `.svg`, with control characters removed and trimmed. The rest
 * of the daemon's name rule is checked here too, so a name the daemon would refuse gets its own message before upload.
 */
export const iconNameFromFile = (file: Pick<File, 'name' | 'type'>): IconNameCheck => {
  if (!SVG_EXTENSION.test(file.name) && file.type !== SVG_MIME_TYPE) {
    return {ok: false, problem: 'not-svg-file'};
  }

  const name = file.name
    .replace(SVG_EXTENSION, '')
    .replace(CONTROL_CHARACTERS, '')
    .trim();

  if (LONE_SURROGATE.test(name) || FORBIDDEN_CHARACTERS.test(name) || !VISIBLE_CHARACTER.test(name)) {
    return {ok: false, problem: 'name-invalid'};
  }

  if ([...name].length > MENU_LIMITS.maxIconNameLength) {
    return {ok: false, problem: 'name-too-long'};
  }

  return {ok: true, name};
};

/**
 * The CSS `mask-image` value that draws an icon: its stored bytes as a base64 data URL. In an image context the
 * browser runs no script and loads nothing else from it, and the SVG never enters the document.
 */
export const iconMaskImage = (svg: string): string => {
  let binary = '';

  for (const byte of new TextEncoder().encode(svg)) {
    binary += String.fromCharCode(byte);
  }

  return `url("data:image/svg+xml;base64,${btoa(binary)}")`;
};
