'use strict';

const callArgumentLayout = require('./call-argument-layout.cjs');
const arrayObjectLayout = require('./array-object-layout.cjs');

const CALL_STATEMENT = {
  selector: [
    'ExpressionStatement[expression.type="CallExpression"]',
    'ExpressionStatement[expression.type="ChainExpression"][expression.expression.type="CallExpression"]',
    'ExpressionStatement[expression.type="AwaitExpression"][expression.argument.type="CallExpression"]',
    'ExpressionStatement[expression.type="AwaitExpression"][expression.argument.type="ChainExpression"]'
      + '[expression.argument.expression.type="CallExpression"]',
  ].join(', '),
};

const ASSIGNMENT_STATEMENT = [
  {selector: 'ExpressionStatement[expression.type="AssignmentExpression"]'},
  'const',
  'let',
  'var',
];

const callAssignmentPaddingEntries = [
  {blankLine: 'always', prev: CALL_STATEMENT, next: ASSIGNMENT_STATEMENT},
  {blankLine: 'always', prev: ASSIGNMENT_STATEMENT, next: CALL_STATEMENT},
];

const isCallStatement = (statement) => {
  if (statement.type !== 'ExpressionStatement') {
    return false;
  }

  const expression = statement.expression;
  if (expression.type === 'CallExpression') {
    return true;
  }

  if (expression.type === 'ChainExpression' && expression.expression.type === 'CallExpression') {
    return true;
  }

  if (expression.type !== 'AwaitExpression') {
    return false;
  }

  const argument = expression.argument;

  return argument.type === 'CallExpression'
    || (argument.type === 'ChainExpression' && argument.expression.type === 'CallExpression');
};

const isAssignmentStatement = (statement) => {
  if (statement.type === 'VariableDeclaration') {
    return ['const', 'let', 'var'].includes(statement.kind);
  }

  return statement.type === 'ExpressionStatement' && statement.expression.type === 'AssignmentExpression';
};

const isCallAssignmentPair = (previous, next) => {
  return (isCallStatement(previous) && isAssignmentStatement(next))
    || (isAssignmentStatement(previous) && isCallStatement(next));
};

const svelteScriptPadding = {
  meta: {
    type: 'layout',
    docs: {
      description: 'Require a blank line between top-level Svelte script calls and assignments.',
    },
    fixable: 'whitespace',
    schema: [],
    messages: {
      blankLine: 'Expected a blank line between a call and an assignment.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    return {
      SvelteScriptElement(node) {
        const statements = node.body;
        if (!Array.isArray(statements)) {
          return;
        }

        for (let index = 1; index < statements.length; index += 1) {
          const previous = statements[index - 1];
          const current = statements[index];
          if (!previous || !current || !isCallAssignmentPair(previous, current)) {
            continue;
          }

          const gap = sourceCode.text.slice(previous.range[1], current.range[0]);
          if (/\r?\n[\t ]*\r?\n/.test(gap)) {
            continue;
          }

          context.report({
            node: current,
            messageId: 'blankLine',
            fix(fixer) {
              const newline = sourceCode.text.includes('\r\n') ? '\r\n' : '\n';
              const currentLine = sourceCode.lines[current.loc.start.line - 1] ?? '';
              const indentation = /^[\t ]*/.exec(currentLine)?.[0] ?? '';

              if (previous.loc.end.line === current.loc.start.line) {
                return fixer.replaceTextRange(
                  [previous.range[1], current.range[0]],
                  `${newline}${newline}${indentation}`,
                );
              }

              const lineStart = sourceCode.getIndexFromLoc({line: current.loc.start.line, column: 0});

              return fixer.insertTextBeforeRange([lineStart, lineStart], newline);
            },
          });
        }
      },
    };
  },
};

const callArgumentLayoutPlugin = {
  rules: {
    'array-object-layout': arrayObjectLayout,
    'call-argument-layout': callArgumentLayout,
    'svelte-script-padding': svelteScriptPadding,
  },
};

module.exports = {
  callArgumentLayoutPlugin,
  callAssignmentPaddingEntries,
  svelteScriptPadding,
};
