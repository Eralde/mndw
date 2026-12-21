import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach, describe, expect, it} from 'vitest';
import * as ts from 'typescript';

const uiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, {recursive: true, force: true});
  }
});

function importedSpecifiers(contents: string): string[] {
  const source = ts.createSourceFile('dist-module.js', contents, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
    }

    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0] !== undefined
      && ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }

    ts.forEachChild(node, visit);
  };

  visit(source);

  return specifiers;
}

describe('UI locale distribution output', () => {
  it('builds dist/i18n.js and its imports without JSON modules', () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), 'mndw-ui-dist-'));
    const distDir = join(temporaryRoot, 'dist');
    const configPath = join(uiRoot, 'tsconfig.build.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile.bind(ts.sys));

    temporaryRoots.push(temporaryRoot);

    if (configFile.error !== undefined) {
      throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n'));
    }

    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      uiRoot,
      {outDir: distDir},
      configPath,
    );
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    const emitResult = program.emit();
    const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program), ...emitResult.diagnostics];

    expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([]);
    expect(emitResult.emitSkipped).toBe(false);

    const pending = [join(distDir, 'i18n.js')];
    const visited = new Set<string>();

    while (pending.length > 0) {
      const modulePath = pending.shift();

      if (modulePath === undefined || visited.has(modulePath)) {
        continue;
      }

      visited.add(modulePath);

      const contents = readFileSync(modulePath, 'utf8');
      const specifiers = importedSpecifiers(contents);

      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(/\.json(?:$|[?#])/);

        if (specifier.startsWith('.')) {
          const dependencyPath = resolve(dirname(modulePath), specifier);

          expect(existsSync(dependencyPath)).toBe(true);

          if (dependencyPath.endsWith('.js')) {
            pending.push(dependencyPath);
          }
        }
      }
    }
  }, 60_000);
});
