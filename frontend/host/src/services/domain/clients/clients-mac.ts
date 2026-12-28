const MAC_PAIR = /^[0-9a-f]{2}$/i;
const MAC_QUAD = /^[0-9a-f]{4}$/i;

/** Colon, hyphen and dot forms, as the device writes them in different places. */
export function canonicalMac(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  for (const separator of [':', '-']) {
    const parts = value.split(separator);

    if (parts.length === 6 && parts.every((part) => MAC_PAIR.test(part))) {
      return parts.join(':').toLowerCase();
    }
  }

  const dots = value.split('.');

  if (dots.length === 3 && dots.every((part) => MAC_QUAD.test(part))) {
    return dots.map((part) => `${part.slice(0, 2)}:${part.slice(2)}`).join(':')
      .toLowerCase();
  }

  return null;
}
