import {readFileSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const INTERNAL_NAME = 'internal';
const NATIVE_HELPERS: Record<string, Array<[string, string]>> = {
  dispatchNativeInput: [['input', 'InputEvent']],
  dispatchNativeChange: [['change', 'Event']],
  dispatchNativeCommit: [['input', 'InputEvent'], ['change', 'Event']],
};
const VALUE_MODEL_TAGS = new Set([
  'mndw-input',
  'mndw-textarea',
  'mndw-select',
  'mndw-segmented',
  'mndw-radio-group',
  'mndw-slider',
]);
const NUMBER_MODEL_TAGS = new Set(['mndw-input', 'mndw-textarea']);
const CHECKED_MODEL_TAGS = new Set(['mndw-switch', 'mndw-checkbox']);
const KNOWN_DISPATCH_HELPERS = new Set(['dispatchBeforeChange', 'dispatchLabelChange']);

const hasAnyFlag = (value: number, ...flags: number[]): boolean => flags.some((flag) => (value & flag) !== 0); // eslint-disable-line no-bitwise -- TypeScript flags are bitsets.

interface PropertyDescription {
  name: string;
  attribute: string | undefined;
  kind: 'string' | 'number' | 'boolean' | 'object';
}

interface EventDescription {
  name: string;
  type: string;
  detail: string | undefined;
  internal: boolean;
  typed: boolean;
}

interface ElementDescription {
  tag: string;
  className: string;
  properties: PropertyDescription[];
  events: EventDescription[];
  formAssociated: boolean;
}

interface RegistryEntry {
  tag: string;
  declaration: ts.ClassDeclaration;
  internal: boolean;
}

const error = (message: string): never => {
  throw new Error(message);
};

const isInternal = (symbol: ts.Symbol | undefined, checker: ts.TypeChecker): boolean =>
  symbol?.getJsDocTags(checker).some((tag) => tag.name === INTERNAL_NAME) ?? false;

const resolveSymbol = (node: ts.Node, checker: ts.TypeChecker): ts.Symbol | undefined => {
  const symbol = checker.getSymbolAtLocation(node);

  if (symbol && hasAnyFlag(symbol.flags, ts.SymbolFlags.Alias)) {
    return checker.getAliasedSymbol(symbol);
  }

  return symbol;
};

const literalValues = (node: ts.Expression, checker: ts.TypeChecker): string[] => {
  const type = checker.getTypeAtLocation(node);
  const parts = type.isUnion() ? type.types : [type];

  if (parts.length === 0 || !parts.every((part) => part.isStringLiteral())) {
    return [];
  }

  return parts.map((part) => part.value);
};

const propertyName = (name: ts.PropertyName): string | undefined => {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }

  return undefined;
};

const readRegistry = (index: ts.SourceFile, checker: ts.TypeChecker): RegistryEntry[] => {
  let registry: RegistryEntry[] | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'REGISTRY') {
      const initializer = node.initializer;

      if (!initializer || !ts.isArrayLiteralExpression(initializer)) {
        throw new Error('registry form not understood');
      }

      registry = initializer.elements.map((entry) => {
        if (!ts.isArrayLiteralExpression(entry) || entry.elements.length !== 2) {
          throw new Error(`registry entry not understood: ${entry.getText()}`);
        }

        const [tagNode, classNode] = entry.elements;

        if (!tagNode || !classNode) {
          throw new Error(`registry entry not understood: ${entry.getText()}`);
        }

        const tag = literalValues(tagNode, checker)[0];
        const symbol = resolveSymbol(classNode, checker);
        const declaration = symbol?.valueDeclaration;

        if (!tag || !symbol || !declaration || !ts.isClassDeclaration(declaration)) {
          throw new Error(`registry entry not understood: ${entry.getText()}`);
        }

        return {
          tag,
          declaration,
          internal: isInternal(symbol, checker),
        };
      });
    }

    ts.forEachChild(node, visit);
  };

  visit(index);

  if (!registry) {
    throw new Error('registry not found');
  }

  return registry;
};

const propertyKind = (type: ts.Type): PropertyDescription['kind'] => {
  const parts = (type.isUnion() ? type.types : [type]).filter((part) =>
    !hasAnyFlag(part.flags, ts.TypeFlags.Undefined, ts.TypeFlags.Null)
  );
  const every = (flag: ts.TypeFlags): boolean =>
    parts.length > 0 && parts.every((part) => hasAnyFlag(part.flags, flag));

  if (every(ts.TypeFlags.StringLike)) {
    return 'string';
  }

  if (every(ts.TypeFlags.NumberLike)) {
    return 'number';
  }

  if (every(ts.TypeFlags.BooleanLike)) {
    return 'boolean';
  }

  return 'object';
};

const isStatic = (member: ts.ClassElement): boolean =>
  ts.canHaveModifiers(member)
  && (ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ?? false);

const isFormAssociated = (member: ts.ClassElement): boolean =>
  isStatic(member)
  && ts.isPropertyDeclaration(member)
  && member.name !== undefined
  && propertyName(member.name) === 'formAssociated'
  && member.initializer?.kind === ts.SyntaxKind.TrueKeyword;

const readPropertyOptions = (
  node: ts.Expression,
  tag: string,
  name: string,
  checker: ts.TypeChecker,
): {attribute: string | undefined; state: boolean} => {
  if (!ts.isObjectLiteralExpression(node)) {
    throw new Error(`${tag}: property options not understood for ${name}`);
  }

  const options = new Map<string, ts.Expression>();

  for (const option of node.properties) {
    if (!ts.isPropertyAssignment(option)) {
      throw new Error(`${tag}: property options not understood for ${name}`);
    }

    const optionName = propertyName(option.name);

    if (!optionName) {
      throw new Error(`${tag}: property options not understood for ${name}`);
    }

    options.set(optionName, option.initializer);
  }

  const state = options.get('state')?.kind === ts.SyntaxKind.TrueKeyword;
  const attributeNode = options.get('attribute');
  let attribute: string | undefined = name.toLowerCase();

  if (attributeNode?.kind === ts.SyntaxKind.FalseKeyword) {
    attribute = undefined;
  } else if (attributeNode) {
    const values = literalValues(attributeNode, checker);

    if (values.length !== 1) {
      throw new Error(`${tag}: attribute form not understood for ${name}`);
    }

    attribute = values[0] ?? error(`${tag}: attribute form not understood for ${name}`);
  }

  return {attribute, state};
};

const extendsEvent = (type: ts.Type): boolean => {
  const name = type.getSymbol()?.getName();

  if (name === 'Event' || name === 'CustomEvent') {
    return true;
  }

  return type.isClassOrInterface() && (type.getBaseTypes() ?? []).some(extendsEvent);
};

const readEvent = (
  node: ts.NewExpression,
  tag: string,
  checker: ts.TypeChecker,
): EventDescription | undefined => {
  const args = node.arguments;

  if (!args || args.length === 0) {
    return undefined;
  }

  const names = literalValues(args[0], checker);
  const constructor = ts.isIdentifier(node.expression) ? node.expression.text : undefined;

  if (constructor !== 'Event' && constructor !== 'CustomEvent') {
    if (extendsEvent(checker.getTypeAtLocation(node))) {
      throw new Error(`${tag}: event constructor not understood: ${node.expression.getText()}`);
    }

    return undefined;
  }

  if (names.length === 0) {
    throw new Error(`${tag}: event name not understood: ${args[0].getText()}`);
  }

  const symbol = resolveSymbol(args[0], checker);
  const internal = isInternal(symbol, checker);
  const detail = constructor === 'CustomEvent' ? node.typeArguments?.[0]?.getText() : undefined;
  const typed = constructor === 'Event' || detail !== undefined;

  if (names.length !== 1) {
    throw new Error(`${tag}: event name must resolve to one literal: ${args[0].getText()}`);
  }

  const [name] = names;

  if (name === undefined) {
    throw new Error(`${tag}: event name not understood: ${args[0].getText()}`);
  }

  if (name.startsWith('mndw') && !typed && !internal) {
    throw new Error(`${tag}: event ${name} needs a declared detail type or @internal`);
  }

  if (detail && !/^[A-Za-z_$][\w$]*$/u.test(detail)) {
    throw new Error(`${tag}: event detail type not understood: ${detail}`);
  }

  return {
    name,
    type: constructor === 'CustomEvent' ? `CustomEvent${detail ? `<${detail}>` : ''}` : 'Event',
    detail,
    internal,
    typed,
  };
};

const readProperty = (
  entry: RegistryEntry,
  instance: ts.Type,
  name: string,
  attribute: string | undefined,
  checker: ts.TypeChecker,
): PropertyDescription | undefined => {
  const member = checker.getPropertyOfType(instance, name);
  const declaration = member?.valueDeclaration;

  if (!member || !declaration) {
    throw new Error(`${entry.tag}: property ${name} has no declared type`);
  }

  const type = checker.getTypeOfSymbol(member);

  if (hasAnyFlag(type.flags, ts.TypeFlags.Any, ts.TypeFlags.Unknown)) {
    throw new Error(`${entry.tag}: property ${name} has no declared type`);
  }

  const modifiers = ts.getCombinedModifierFlags(declaration);

  if (hasAnyFlag(modifiers, ts.ModifierFlags.Private, ts.ModifierFlags.Protected)) {
    return undefined;
  }

  return {name, attribute, kind: propertyKind(type)};
};

const hasPropertyMetadata = (entry: RegistryEntry): boolean =>
  entry.declaration.members.some((member) => {
    if (!isStatic(member) || !ts.isPropertyDeclaration(member) || !member.name) {
      return false;
    }

    const name = propertyName(member.name);

    return name === 'properties' || name === 'observedAttributes';
  });

const readProperties = (
  entry: RegistryEntry,
  instance: ts.Type,
  checker: ts.TypeChecker,
): PropertyDescription[] => {
  const properties: PropertyDescription[] = [];

  for (const member of entry.declaration.members) {
    if (!isStatic(member) || !ts.isPropertyDeclaration(member) || !member.name) {
      continue;
    }

    const memberName = propertyName(member.name);

    if (memberName === 'properties') {
      const initializer = member.initializer;

      if (!initializer || !ts.isObjectLiteralExpression(initializer)) {
        throw new Error(`${entry.tag}: properties form not understood`);
      }

      for (const item of initializer.properties) {
        if (!ts.isPropertyAssignment(item)) {
          throw new Error(`${entry.tag}: property entry not understood: ${item.getText()}`);
        }

        const name = propertyName(item.name);

        if (!name) {
          throw new Error(`${entry.tag}: property entry not understood: ${item.getText()}`);
        }

        const options = readPropertyOptions(item.initializer, entry.tag, name, checker);

        if (!options.state) {
          const property = readProperty(entry, instance, name, options.attribute, checker);

          if (property) {
            properties.push(property);
          }
        }
      }
    } else if (memberName === 'observedAttributes') {
      const initializer = member.initializer;

      if (!initializer || !ts.isArrayLiteralExpression(initializer)) {
        throw new Error(`${entry.tag}: observedAttributes form not understood`);
      }

      for (const attribute of initializer.elements) {
        const values = literalValues(attribute, checker);

        if (values.length !== 1) {
          throw new Error(`${entry.tag}: observed attribute not understood: ${attribute.getText()}`);
        }

        const [name] = values;

        if (name === undefined) {
          throw new Error(`${entry.tag}: observed attribute not understood: ${attribute.getText()}`);
        }

        const property = readProperty(entry, instance, name, name, checker);

        if (property) {
          properties.push(property);
        }
      }
    }
  }

  return properties;
};

const helperDispatchesEvent = (call: ts.CallExpression, checker: ts.TypeChecker): boolean => {
  const declaration = resolveSymbol(call.expression, checker)?.valueDeclaration;
  const initializer = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  const body = declaration && ts.isFunctionDeclaration(declaration)
    ? declaration.body
    : initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
    ? initializer.body
    : undefined;

  if (!body) {
    return false;
  }

  let dispatches = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'dispatchEvent'
    ) {
      dispatches = true;
    }

    if (!dispatches) {
      ts.forEachChild(node, visit);
    }
  };

  visit(body);

  return dispatches;
};

const readEvents = (entry: RegistryEntry, checker: ts.TypeChecker): EventDescription[] => {
  const events = new Map<string, EventDescription>();
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node)) {
      const event = readEvent(node, entry.tag, checker);

      if (event) {
        if (!event.internal) {
          const previous = events.get(event.name);

          if (previous && previous.type !== event.type) {
            throw new Error(`${entry.tag}: event ${event.name} has conflicting types`);
          }

          events.set(event.name, event);
        }
      }
    }

    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const helperName = resolveSymbol(node.expression, checker)?.getName() ?? node.expression.text;

      for (const [name, type] of NATIVE_HELPERS[node.expression.text] ?? []) {
        events.set(name, {name, type, detail: undefined, internal: false, typed: true});
      }

      if (node.expression.text === 'dispatchBeforeChange') {
        const name = 'mndwbeforechange';

        events.set(
          name,
          {
            name,
            type: 'MndwBeforeChangeEvent',
            detail: undefined,
            internal: false,
            typed: true,
          },
        );
      }

      if (
        node.arguments?.some((argument) => argument.kind === ts.SyntaxKind.ThisKeyword)
        && !NATIVE_HELPERS[helperName]
        && !KNOWN_DISPATCH_HELPERS.has(helperName)
        && helperDispatchesEvent(node, checker)
      ) {
        throw new Error(`${entry.tag}: event dispatch helper not understood: ${node.expression.text}`);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(entry.declaration);

  return [...events.values()].sort((left, right) => left.name.localeCompare(right.name));
};

const describe = (entry: RegistryEntry, checker: ts.TypeChecker): ElementDescription => {
  const className = entry.declaration.name?.text;
  const symbol = entry.declaration.name ? checker.getSymbolAtLocation(entry.declaration.name) : undefined;

  if (!className || !symbol) {
    throw new Error(`registry entry not understood: ${entry.tag}`);
  }

  if (!hasPropertyMetadata(entry)) {
    throw new Error(`${entry.tag}: no static properties or observedAttributes field found`);
  }

  return {
    tag: entry.tag,
    className,
    properties: readProperties(entry, checker.getDeclaredTypeOfSymbol(symbol), checker),
    events: readEvents(entry, checker),
    formAssociated: entry.declaration.members.some(isFormAssociated),
  };
};

export const readElements = (root: string = ROOT): ElementDescription[] => {
  const indexPath = join(root, 'src/index.ts');

  if (
    ts.sys.readFile(indexPath)?.includes('./icon/generated/names.js')
    && !ts.sys.fileExists(join(root, 'src/icon/generated/names.ts'))
  ) {
    throw new Error('Generated icon names are missing; run pnpm --filter @mndw/ui generate-icons');
  }

  const configPath = join(root, 'tsconfig.build.json');
  const configFile = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));

  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n'));
  }

  const config = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);
  const program = ts.createProgram([indexPath], {...config.options, noEmit: true});
  const checker = program.getTypeChecker();
  const index = program.getSourceFile(indexPath);

  if (!index) {
    throw new Error('src/index.ts could not be read');
  }

  const entries = readRegistry(index, checker);
  const publicEntries = entries.filter((entry) => !entry.internal);

  return publicEntries.map((entry) => describe(entry, checker)).sort((left, right) =>
    left.tag.localeCompare(right.tag)
  );
};

const classRef = (element: ElementDescription): string =>
  element.className === 'MndwTable' ? 'MndwTable<any>' : element.className;

const propertyKey = (name: string): string =>
  /^[a-z_$][\w$]*$/iu.test(name) ? name : `'${name.replaceAll('\'', '\\\'')}'`;

const valueType = (element: ElementDescription, property: PropertyDescription, numberText: boolean): string => {
  const own = `${classRef(element)}['${property.name}']`;

  return `${own}${
    numberText && property.kind === 'number' && property.attribute ? ' | `${number}`' : ''
  } | null | undefined`;
};

const importsFor = (elements: ElementDescription[]): string => {
  const names = new Set(elements.map((element) => element.className));

  for (const event of elements.flatMap((element) => element.events)) {
    if (event.detail) {
      names.add(event.detail);
    }

    if (event.type === 'MndwBeforeChangeEvent') {
      names.add(event.type);
    }
  }

  return `import type {\n${
    [...names].sort().map((name) => `  ${name},\n`)
      .join('')
  }} from '@mndw/ui';\n`;
};

const renderSvelte = (elements: ElementDescription[]): string => {
  const output = [
    '// Generated by scripts/generate-elements.ts from the element sources. Do not edit.\n',
    'import type {EventHandler, HTMLAttributes} from \'svelte/elements\';\n',
    importsFor(elements),
    '\ntype Base<Element extends EventTarget, Own extends PropertyKey> = Omit<HTMLAttributes<Element>, Own>;\n',
  ];

  for (const element of elements) {
    const lines: string[] = [];
    const ownNames = new Set<string>();

    for (const property of element.properties) {
      for (const name of new Set([property.name, property.attribute ?? property.name])) {
        ownNames.add(name);
        lines.push(`  ${propertyKey(name)}?: ${valueType(element, property, true)};\n`);
      }
    }

    if (element.formAssociated) {
      ownNames.add('form');
      lines.push('  form?: string | null | undefined;\n');
    }

    for (const event of element.events) {
      for (const name of [`on${event.name}`, `on:${event.name}`]) {
        ownNames.add(name);
        lines.push(`  ${propertyKey(name)}?: EventHandler<${event.type}, ${classRef(element)}> | null | undefined;\n`);
      }
    }

    const own = [...ownNames].map((name) => `'${name}'`).join(' | ') || 'never';

    output.push(
      `\nexport interface ${element.className}Attributes\n  extends Base<${classRef(element)}, ${own}>\n{\n${
        lines.join('')
      }}\n`,
    );
  }

  output.push('\ndeclare module \'svelte/elements\' {\n  export interface SvelteHTMLElements {\n');

  for (const element of elements) {
    output.push(`    '${element.tag}': ${element.className}Attributes;\n`);
  }

  output.push('  }\n}\n');

  return output.join('');
};

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const renderVue = (elements: ElementDescription[]): string => {
  const output = [
    '// Generated by scripts/generate-elements.ts from the element sources. Do not edit.\n',
    'import type {HTMLAttributes, ReservedProps} from \'vue\';\n',
    importsFor(elements),
    '\ntype Html = {[K in keyof HTMLAttributes]?: HTMLAttributes[K] | null} & {slot?: string; autofocus?: boolean | null};\n',
    'type Base<Own extends PropertyKey> = Omit<Html, Own>;\n',
    '\ntype On<E, Element> = (event: E & {currentTarget: Element}) => void;\n',
    'type Tag<Props> = new () => {$props: Props; $slots: Record<string, () => unknown>};\n',
  ];

  for (const element of elements) {
    const lines: string[] = [];
    const ownNames = new Set<string>();

    for (const property of element.properties) {
      ownNames.add(property.name);
      lines.push(`  ${propertyKey(property.name)}?: ${valueType(element, property, true)};\n`);
    }

    if (element.formAssociated) {
      ownNames.add('form');
      lines.push('  form?: string | null;\n');
    }

    for (const event of element.events) {
      const name = `on${capitalized(event.name)}`;

      ownNames.add(name);
      lines.push(`  ${name}?: On<${event.type}, ${classRef(element)}>;\n`);
    }

    if (VALUE_MODEL_TAGS.has(element.tag)) {
      lines.push(
        `  modelValue?: ${element.className}['value'] | null${
          NUMBER_MODEL_TAGS.has(element.tag) ? ' | number' : ''
        };\n  modelModifiers?: Partial<Record<'lazy' | 'number' | 'trim', true>>;\n`,
      );
    } else if (CHECKED_MODEL_TAGS.has(element.tag)) {
      lines.push('  /** Makes `v-model` track `checked`. */\n  type?: \'checkbox\';\n  modelValue?: boolean;\n');
    }

    const own = [...ownNames].map((name) => `'${name}'`).join(' | ') || 'never';

    output.push(
      `\nexport interface ${element.className}Props\n  extends Base<${own}>, ReservedProps\n{\n${lines.join('')}}\n`,
    );
  }

  output.push(
    '\ndeclare module \'vue\' {\n  export interface HTMLAttributes {\n    slot?: string;\n  }\n\n  export interface GlobalComponents {\n',
  );

  for (const element of elements) {
    output.push(`    '${element.tag}': Tag<${element.className}Props>;\n`);
  }

  output.push('  }\n}\n');

  return output.join('');
};

export const generatedFiles = (root: string = ROOT): Map<string, string> => {
  const elements = readElements(root);
  const adapterRoot = resolve(root, '..');

  return new Map([
    [join(adapterRoot, 'ui-svelte/src/elements.ts'), renderSvelte(elements)],
    [join(adapterRoot, 'ui-vue/src/elements.ts'), renderVue(elements)],
  ]);
};

const main = (): void => {
  const check = process.argv.includes('--check');

  if (process.argv.slice(2).some((arg) => arg !== '--check')) {
    console.error('Usage: generate-elements.ts [--check]');

    process.exitCode = 1;

    return;
  }

  try {
    const stale: string[] = [];

    for (const [path, content] of generatedFiles()) {
      let current = '';

      try {
        current = readFileSync(path, 'utf8');
      } catch {
        current = '';
      }

      if (current !== content) {
        if (check) {
          stale.push(relative(ROOT, path));
        } else {
          writeFileSync(path, content);
        }
      }
    }

    if (stale.length > 0) {
      console.error(
        `Generated element types are stale: ${stale.join(', ')}; run pnpm --filter @mndw/ui generate-elements`,
      );

      process.exitCode = 1;

      return;
    }

    console.log(check ? 'Generated element types are current.' : 'Generated element types.');
  } catch (caught) {
    console.error(`Cannot generate element types: ${caught instanceof Error ? caught.message : String(caught)}`);

    process.exitCode = 1;
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
