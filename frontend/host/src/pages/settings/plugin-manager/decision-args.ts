/**
 * Arguments of an approve or deny call: a first install names only the plugin, and an update also names the digest of
 * the staged archive being decided, so the daemon can refuse a decision about an archive that was since replaced.
 */
export function decisionArgs(name: string, update: string | undefined): [name: string, update?: string] {
  return update === undefined ? [name] : [name, update];
}
