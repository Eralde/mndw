/** `system backup password validate`'s verdict on a key; the router refuses to set a `low` one. */
export type Strength = 'low' | 'fair' | 'good';

export interface KeyStrength {
  strength: Strength;
  /** Only with `low`: `too-short`, `blocklist`, `format`, `truncated`, or a word this page does not know. */
  reason: string | null;
  /** The router's limits; absent from the reply once the key is long enough. */
  required: number | null;
  recommended: number | null;
  maximum: number | null;
}

/** What the router said when the firmware was checked; used only while a reply leaves a number out. */
export const DEFAULT_LIMITS = {required: 8, maximum: 64} as const;

const STRENGTHS: readonly string[] = ['low', 'fair', 'good'];

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const numberOrNull = (value: unknown): number | null => {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

/** The inner reply of `validate`. An answer that is not a verdict gives null: the page then says nothing. */
export function decodeStrength(value: unknown): KeyStrength | null {
  if (!isRecord(value) || typeof value.strength !== 'string' || !STRENGTHS.includes(value.strength)) {
    return null;
  }

  const length = isRecord(value.length) ? value.length : {};

  return {
    strength: value.strength as Strength,
    reason: typeof value.reason === 'string' ? value.reason : null,
    required: numberOrNull(length.required),
    recommended: numberOrNull(length.recommended),
    maximum: numberOrNull(length.maximum),
  };
}
