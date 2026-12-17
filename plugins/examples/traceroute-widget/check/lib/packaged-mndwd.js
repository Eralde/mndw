// Prints the path of the `mndwd` binary the CLI ships (`@mndw/mndwd-<platform>-<arch>`, an optional dependency of
// `@mndw/cli`). The host wrappers of `check.js --backend` use it when no `mndwd` is on PATH.
import {createRequire} from 'node:module';
import path from 'node:path';

import {isMainModule} from '../../../../../build/lib/is-main-module.mjs';

export function packagedMndwd(platform = process.platform, arch = process.arch, requireFrom = import.meta.url) {
  const own = createRequire(requireFrom);
  // `@mndw/cli` does not export its package.json: a file it does export locates the package.
  const cli = createRequire(own.resolve('@mndw/cli/mndwd-platforms'));
  const name = `@mndw/mndwd-${platform}-${arch}`;
  const manifest = cli.resolve(`${name}/package.json`);

  return path.join(path.dirname(manifest), 'bin', platform === 'win32' ? 'mndwd.exe' : 'mndwd');
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    process.stdout.write(`${packagedMndwd()}\n`);
  } catch (error) {
    process.stderr.write(`no packaged mndwd for ${process.platform}-${process.arch}: ${error.message}\n`);
    process.exitCode = 1;
  }
}
