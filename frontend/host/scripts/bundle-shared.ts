import fs from 'node:fs';
import path from 'node:path';
import {angularLinkerEsbuildPlugin} from '@mndw/angular-compiler/linker';
import {SHARED_DEPENDENCIES} from '@mndw/sdk-internal/shared-dependencies';
import {type BuildOptions, build} from 'esbuild';
import {SHARED_BUILD_CONTEXT, verifySharedVersions} from './shared-versions.js';

// Builds the host-provided shared-dependency bundles into a selected directory, one versioned
// file per entry (`<bundle>@<version>.js`) matching the import map the host injects.
// All frameworks' bundles ship (base + vue + angular). The Angular identity invariant is encoded by
// SHARED_DEPENDENCIES and must not be changed here. Before building, every declared version is checked
// against the package esbuild resolves from the working directory, so a stale stamp fails the build.
// Angular's npm files hold partial declarations that the browser would finish through `new Function`; the
// linker plugin finishes them here, so the bundles run under a script policy that blocks eval.
function outputDirectory(args: readonly string[]): string {
  const outIndex = args.indexOf('--out');

  if (outIndex === -1) {
    return path.resolve(import.meta.dirname, '..', 'dist', 'shared');
  }

  const outPath = args[outIndex + 1];

  if (outPath === undefined || outPath.startsWith('--')) {
    throw new Error('Expected a directory after --out');
  }

  return path.resolve(process.cwd(), outPath);
}

const outDir = outputDirectory(process.argv.slice(2));

async function bundleShared(): Promise<void> {
  const entries = SHARED_DEPENDENCIES;

  await verifySharedVersions(entries, process.cwd());

  fs.mkdirSync(outDir, {recursive: true});

  await Promise.all(entries.map((entry) => {
    const options: BuildOptions = {
      ...SHARED_BUILD_CONTEXT,
      outfile: path.join(outDir, `${entry.bundle}@${entry.version}.js`),
      minify: true,
      external: entry.external,
      plugins: [angularLinkerEsbuildPlugin()],
    };

    if (entry.stdin !== undefined) {
      options.stdin = {contents: entry.stdin, resolveDir: process.cwd(), loader: 'ts'};
    } else if (entry.entryPoint === undefined) {
      throw new Error(`Shared bundle ${entry.bundle} has neither stdin nor an entry point`);
    } else {
      options.entryPoints = [entry.entryPoint];
    }

    if (entry.banner !== undefined) {
      options.banner = {js: entry.banner};
    }

    return build(options);
  }));

  console.log(`Built ${entries.length} shared bundles in ${path.relative(process.cwd(), outDir)}/`);
}

bundleShared().catch((err: unknown) => {
  console.error('Failed to bundle shared externals:', err);
  process.exit(1);
});
