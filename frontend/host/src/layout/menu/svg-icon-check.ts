import {type SvgIconCheck, checkSvgIcon as checkSvgIconBytes} from '@mndw/sdk-internal/svg-icon-check';

export {SVG_ICON_MAX_BYTES, type SvgIconCheck, type SvgIconRefusal} from '@mndw/sdk-internal/svg-icon-check';

/**
 * The browser's own XML parser must be able to read the file before the browser can draw it. The parsed document is
 * local to this function, never attached, adopted, imported or rendered, and the bytes are never inserted as markup.
 */
const browserParses = (text: string): boolean => {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');

  return parsed.documentElement !== null && parsed.getElementsByTagName('parsererror').length === 0;
};

/** The check of `@mndw/sdk-internal` with the browser's parser as its last gate. */
export const checkSvgIcon = (bytes: Uint8Array): SvgIconCheck => checkSvgIconBytes(bytes, browserParses);
