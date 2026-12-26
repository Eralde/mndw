'use strict';

const PRINT_WIDTH = 120;

const getLineIndent = (sourceCode, line) => {
  return /^[\t ]*/.exec(sourceCode.lines[line - 1] ?? '')?.[0] ?? '';
};

const getObjectIndent = (sourceCode, array, object) => {
  const line = sourceCode.lines[object.loc.start.line - 1] ?? '';
  const beforeObject = line.slice(0, object.loc.start.column);
  if (/^[\t ]*$/.test(beforeObject)) {
    return beforeObject;
  }

  return `${getLineIndent(sourceCode, array.loc.start.line)}  `;
};

const shiftBlock = (sourceCode, node, targetIndent) => {
  const raw = sourceCode.getText(node);
  const originalIndent = getLineIndent(sourceCode, node.loc.start.line);
  const indentDelta = targetIndent.length - originalIndent.length;
  const templateElements = [];

  const collectTemplateElements = (child) => {
    if (child.type === 'TemplateElement') {
      templateElements.push(child.range);

      return;
    }

    for (const [key, value] of Object.entries(child)) {
      if (key === 'parent') {
        continue;
      }

      if (Array.isArray(value)) {
        for (const nested of value) {
          if (nested && typeof nested === 'object' && typeof nested.type === 'string') {
            collectTemplateElements(nested);
          }
        }
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        collectTemplateElements(value);
      }
    }
  };

  collectTemplateElements(node);

  const lines = raw.split(/(\r?\n)/);
  let sourceOffset = node.range[0];

  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index];
    const lineOffset = sourceOffset;

    if (index > 0) {
      const isTemplateText = templateElements.some(([start, end]) => {
        return lineOffset > start && lineOffset < end;
      });

      if (!isTemplateText && line.trim() === '') {
        lines[index] = '';
      } else if (!isTemplateText) {
        const leadingWhitespace = /^[\t ]*/.exec(line)?.[0] ?? '';
        const shiftedWhitespace = indentDelta >= 0
          ? `${leadingWhitespace}${' '.repeat(indentDelta)}`
          : leadingWhitespace.slice(0, Math.max(0, leadingWhitespace.length + indentDelta));
        lines[index] = `${shiftedWhitespace}${line.slice(leadingWhitespace.length)}`;
      }
    }

    sourceOffset += line.length;
    if (index + 1 < lines.length) {
      sourceOffset += lines[index + 1].length;
    }
  }

  return lines.join('');
};

const hasMultilineFunctionBody = (node) => {
  let found = false;

  const visit = (child) => {
    if (found || !child || typeof child !== 'object') {
      return;
    }

    if (
      ['ArrowFunctionExpression', 'FunctionExpression'].includes(child.type)
      && child.body?.type === 'BlockStatement'
      && child.body.loc.start.line !== child.body.loc.end.line
    ) {
      found = true;

      return;
    }

    for (const [key, value] of Object.entries(child)) {
      if (key === 'parent') {
        continue;
      }

      if (Array.isArray(value)) {
        for (const nested of value) {
          visit(nested);
        }
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visit(value);
      }
    }
  };

  visit(node);

  return found;
};

const noSpaceBefore = new Set([',', ';', ':', '.', '?.', ')', ']', '}', '(', '[']);
const noSpaceAfter = new Set(['{', '[', '(', '.', '?.']);
const spacedKeywordsBeforeParen = new Set(['function', 'if', 'switch', 'catch', 'with']);

const needsSpace = (previous, current) => {
  if (noSpaceBefore.has(current.value)) {
    return current.value === '(' && spacedKeywordsBeforeParen.has(previous.value);
  }

  if (noSpaceAfter.has(previous.value)) {
    return false;
  }

  if (previous.value === ',' || previous.value === ':' || previous.value === ';') {
    return true;
  }

  if (previous.type === 'Punctuator' || current.type === 'Punctuator') {
    return true;
  }

  return true;
};

const getInlineText = (sourceCode, node) => {
  const tokens = sourceCode.getTokens(node, {includeComments: true});
  let text = '';

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }

    if (index > 0) {
      const previous = tokens[index - 1];
      if (previous) {
        const gap = sourceCode.text.slice(previous.range[1], token.range[0]);
        if (gap.length > 0 && needsSpace(previous, token)) {
          text += ' ';
        }
      }
    }

    text += sourceCode.getText(token).replace(/\r?\n[\t ]*/gu, ' ');
  }

  return text;
};

const isLongObject = (sourceCode, array, object) => {
  if (hasMultilineFunctionBody(object)) {
    return true;
  }

  const indentation = getObjectIndent(sourceCode, array, object);

  return indentation.length + getInlineText(sourceCode, object).length + 1 > PRINT_WIDTH;
};

const getCalleeRootName = (callee) => {
  if (callee.type === 'Identifier') {
    return callee.name;
  }

  if (callee.type === 'MemberExpression') {
    return getCalleeRootName(callee.object);
  }

  if (callee.type === 'CallExpression') {
    return getCalleeRootName(callee.callee);
  }

  if (callee.type === 'ChainExpression') {
    return getCalleeRootName(callee.expression);
  }

  return null;
};

const isTestTableArray = (node) => {
  const parent = node.parent;
  if (parent?.type !== 'CallExpression' || !parent.arguments.includes(node)) {
    return false;
  }

  const callee = parent.callee.type === 'ChainExpression' ? parent.callee.expression : parent.callee;

  return callee.type === 'MemberExpression'
    && !callee.computed
    && callee.property.type === 'Identifier'
    && callee.property.name === 'each'
    && ['describe', 'it', 'test'].includes(getCalleeRootName(callee.object));
};

const hasOnePropertyPerLine = (sourceCode, object) => {
  const properties = object.properties;
  if (properties.length === 0) {
    return true;
  }

  if (properties[0]?.loc.start.line <= object.loc.start.line) {
    return false;
  }

  for (let index = 1; index < properties.length; index += 1) {
    const previous = properties[index - 1];
    const current = properties[index];
    if (!previous || !current || current.loc.start.line <= previous.loc.end.line) {
      return false;
    }
  }

  const lastProperty = properties.at(-1);
  const closingBrace = sourceCode.getLastToken(object);
  if (!lastProperty || !closingBrace || lastProperty.loc.end.line >= closingBrace.loc.start.line) {
    return false;
  }

  return sourceCode.getTokenBefore(closingBrace)?.value === ',';
};

const getGapComments = (sourceCode, start, end) => {
  return sourceCode.getAllComments().filter((comment) => {
    return comment.range[0] >= start && comment.range[1] <= end;
  });
};

const formatComments = (comments, previous, indentation, newline) => {
  let trailing = '';
  let following = '';

  for (const comment of comments) {
    const text = comment.value;
    const commentText = comment.type === 'Line' ? `//${text}` : `/*${text}*/`;
    if (previous && comment.loc.start.line === previous.loc.end.line) {
      trailing += ` ${commentText}`;
    } else {
      following += `${indentation}${commentText}${newline}`;
    }
  }

  return {trailing, following};
};

const formatObject = (sourceCode, array, object, newline) => {
  const objectIndent = getObjectIndent(sourceCode, array, object);
  const propertyIndent = `${objectIndent}  `;
  const properties = object.properties;
  let output = `{${newline}`;

  if (properties.length === 0) {
    return '{}';
  }

  const openingComments = getGapComments(sourceCode, object.range[0] + 1, properties[0].range[0]);
  output += formatComments(openingComments, null, propertyIndent, newline).following;

  for (let index = 0; index < properties.length; index += 1) {
    const property = properties[index];
    const nextProperty = properties[index + 1];
    if (!property) {
      continue;
    }

    output += `${propertyIndent}${shiftBlock(sourceCode, property, propertyIndent)},`;
    const gapEnd = nextProperty?.range[0] ?? object.range[1] - 1;
    const comments = getGapComments(sourceCode, property.range[1], gapEnd);
    const {trailing, following} = formatComments(comments, property, propertyIndent, newline);
    output += `${trailing}${newline}${following}`;
  }

  return `${output}${objectIndent}}`;
};

module.exports = {
  meta: {
    type: 'layout',
    docs: {
      description: 'Put object properties on separate lines when an array contains a long object.',
    },
    fixable: 'whitespace',
    schema: [],
    messages: {
      layout: 'Put each object property on its own line when an object in the array exceeds 120 columns.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    return {
      ArrayExpression(node) {
        if (isTestTableArray(node)) {
          return;
        }

        const objects = node.elements.filter((element) => element?.type === 'ObjectExpression');
        if (!objects.some((object) => isLongObject(sourceCode, node, object))) {
          return;
        }

        if (objects.every((object) => hasOnePropertyPerLine(sourceCode, object))) {
          return;
        }

        const newline = sourceCode.text.includes('\r\n') ? '\r\n' : '\n';
        context.report({
          node,
          messageId: 'layout',
          fix(fixer) {
            return objects
              .filter((object) => !hasOnePropertyPerLine(sourceCode, object))
              .map((object) => fixer.replaceText(object, formatObject(sourceCode, node, object, newline)));
          },
        });
      },
    };
  },
};
