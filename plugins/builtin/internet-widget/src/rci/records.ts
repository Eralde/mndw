export type UnknownRecord = Readonly<Record<string, unknown>>;

export const isRecord = (value: unknown): value is UnknownRecord => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

export const toText = (value: unknown): string => {
  return typeof value === 'string' ? value.trim() : '';
};

export const toFiniteNumber = (value: unknown): number | null => {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

/** The list of one reply: the reply itself, or the value under `key` of a record reply. Never throws. */
export const listOf = (reply: unknown, key: string): readonly unknown[] => {
  if (Array.isArray(reply)) {
    return reply;
  }

  if (isRecord(reply)) {
    const inner = reply[key];

    return Array.isArray(inner) ? inner : [];
  }

  return [];
};

/** A device error answered as a value: `{status: [{status: 'error', …}]}`. */
export const isErrorReply = (reply: unknown): boolean => {
  if (!isRecord(reply) || !Array.isArray(reply.status)) {
    return false;
  }

  return reply.status.some((entry) => isRecord(entry) && entry.status === 'error');
};
