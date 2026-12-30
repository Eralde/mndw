/**
 * Arguments of an approve or deny call: an update carries its staged digest, and a first install carries the digest
 * of the archive shown in the review dialog.
 */
export function decisionArgs(
  name: string,
  update: string | undefined,
  install?: string,
): [name: string, update?: string, install?: string] {
  if (install !== undefined) {
    return [name, update, install];
  }

  return update === undefined ? [name] : [name, update];
}
