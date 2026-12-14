/**
 * The inner replies of `system backup password validate` as the router gave them (firmware 6.0 Alpha 0, recorded on a
 * KN-3811). The reply never contains the key, so none of the tried keys is kept here: each entry is named after what
 * the router decided.
 */
const LENGTH = {required: 8, recommended: 15, maximum: 64};

export const VALIDATE_REPLIES = {
  tooShort: {strength: 'low', reason: 'too-short', length: LENGTH},
  blocklist: {strength: 'low', reason: 'blocklist', length: LENGTH},
  formatShort: {strength: 'low', reason: 'format', length: LENGTH},
  formatLong: {strength: 'low', reason: 'format'},
  fairShort: {strength: 'fair', length: LENGTH},
  fairLong: {strength: 'fair'},
  good: {strength: 'good'},
  truncated: {strength: 'low', reason: 'truncated'},
} as const satisfies Record<string, Record<string, unknown>>;

export type ValidateReply = keyof typeof VALIDATE_REPLIES;
