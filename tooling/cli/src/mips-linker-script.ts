import {writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {type ProductTarget} from './go-target.js';

const DISCARD_PDR_SCRIPT = 'SECTIONS { /DISCARD/ : { *(.pdr) } }\nINSERT AFTER .text;\n';

/** Writes a linker script that drops MIPS debug procedure records, which add no runtime information. */
export function writeMipsPdrDiscardLinkerScript(
  target: ProductTarget | undefined,
  temporaryDirectory: string,
): string | undefined {
  if (target !== 'mips' && target !== 'mipsel') {
    return undefined;
  }

  const linkerScript = join(temporaryDirectory, 'discard-pdr.ld');

  writeFileSync(linkerScript, DISCARD_PDR_SCRIPT);

  return linkerScript;
}
