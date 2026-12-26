import {RuleTester} from 'eslint';
import stylistic from '@stylistic/eslint-plugin';
import {describe, it} from 'vitest';
import svelteParser from 'svelte-eslint-parser';
import tseslint from 'typescript-eslint';
import arrayObjectLayout from './array-object-layout.cjs';
import {callAssignmentPaddingEntries, svelteScriptPadding} from './style-rules.cjs';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const ruleTester = new RuleTester();
const paddingRule = stylistic.rules['padding-line-between-statements'];
const svelteLanguageOptions = {
  parser: svelteParser,
  parserOptions: {parser: tseslint.parser},
};

const withPaddingOptions = (testCase) => {
  if (typeof testCase === 'string') {
    return {code: testCase, options: callAssignmentPaddingEntries};
  }

  return {...testCase, options: callAssignmentPaddingEntries};
};

ruleTester.run(
  'array-object-layout',
  arrayObjectLayout,
  {
    valid: [
      'const items = [{id: \'short\'}, {id: \'other\'}];',
      `const items = ['${'x'.repeat(130)}', {id: 'short'}, 1];`,
      `it.each([{description: '${'x'.repeat(130)}'}, {id: 'short'}])('works', () => {});`,
    ],
    invalid: [
      {
        code: `const items = [\n  {id: 'short'},\n  {description: '${'x'.repeat(130)}'},\n];`,
        output: `const items = [\n  {\n    id: 'short',\n  },\n  {\n    description: '${'x'.repeat(130)}',\n  },\n];`,
        errors: [{messageId: 'layout'}],
      },
      {
        code: `const groups = [\n  [\n    {id: 'short'},\n    {description: '${'x'.repeat(130)}'},\n  ],\n];`,
        output: `const groups = [\n  [\n    {\n      id: 'short',\n    },\n    {\n      description: '${'x'.repeat(130)}',\n    },\n  ],\n];`,
        errors: [{messageId: 'layout'}],
      },
      {
        code: [
          'const items = [',
          "  {id: 'short'},",
          '  {onClick: () => {',
          '    performAction();',
          '  }},',
          '];',
        ].join('\n'),
        output: [
          'const items = [',
          '  {',
          "    id: 'short',",
          '  },',
          '  {',
          '    onClick: () => {',
          '      performAction();',
          '    },',
          '  },',
          '];',
        ].join('\n'),
        errors: [{messageId: 'layout'}],
      },
      {
        filename: 'Component.svelte',
        languageOptions: svelteLanguageOptions,
        code: `<script lang="ts">\nconst items = [\n  {id: 'short'},\n  {description: '${'x'.repeat(130)}'},\n];\n</script>`,
        output: `<script lang="ts">\nconst items = [\n  {\n    id: 'short',\n  },\n  {\n    description: '${'x'.repeat(130)}',\n  },\n];\n</script>`,
        errors: [{messageId: 'layout'}],
      },
    ],
  },
);

ruleTester.run(
  'call-assignment-padding',
  paddingRule,
  {
    valid: [
      'function run() { call();\n\nconst value = 1; }',
      'function run() { first();\nsecond(); }',
      'function run() { let first;\nlet second; }',
      'function run() { const first = 1;\nconst second = 2; }',
      'function run() { new Foo();\nconst value = 1; }',
      {
        filename: 'Component.svelte',
        languageOptions: svelteLanguageOptions,
        code: '<script lang="ts">\nfunction run() {\n  call();\n\n  const value = 1;\n}\n</script>',
      },
    ].map(withPaddingOptions),
    invalid: [
      {
        code: 'function run() {\n  call();\n  const value = 1;\n}',
        output: 'function run() {\n  call();\n\n  const value = 1;\n}',
        errors: [{messageId: 'expectedBlankLine'}],
      },
      {
        code: 'async function run() {\n  const value = 1;\n  await call();\n}',
        output: 'async function run() {\n  const value = 1;\n\n  await call();\n}',
        errors: [{messageId: 'expectedBlankLine'}],
      },
      {
        code: 'function run() {\n  call();\n  count += 1;\n}',
        output: 'function run() {\n  call();\n\n  count += 1;\n}',
        errors: [{messageId: 'expectedBlankLine'}],
      },
      {
        code: 'function run() {\n  call();\n  count = 1;\n}',
        output: 'function run() {\n  call();\n\n  count = 1;\n}',
        errors: [{messageId: 'expectedBlankLine'}],
      },
      {
        code: 'function run() {\n  count = 1;\n  handler?.();\n}',
        output: 'function run() {\n  count = 1;\n\n  handler?.();\n}',
        errors: [{messageId: 'expectedBlankLine'}],
      },
      {
        code: 'function run() {\n  call();\n  let value;\n}',
        output: 'function run() {\n  call();\n\n  let value;\n}',
        errors: [{messageId: 'expectedBlankLine'}],
      },
      {
        code: 'switch (value) {\n  case 1:\n    call();\n    const result = 1;\n    break;\n}',
        output: 'switch (value) {\n  case 1:\n    call();\n\n    const result = 1;\n    break;\n}',
        errors: [{messageId: 'expectedBlankLine'}],
      },
      {
        filename: 'Component.svelte',
        languageOptions: svelteLanguageOptions,
        code: '<script lang="ts">\nfunction run() {\n  call();\n  const value = 1;\n}\n</script>',
        output: '<script lang="ts">\nfunction run() {\n  call();\n\n  const value = 1;\n}\n</script>',
        errors: [{messageId: 'expectedBlankLine'}],
      },
    ].map(withPaddingOptions),
  },
);

ruleTester.run(
  'svelte-script-padding',
  svelteScriptPadding,
  {
    valid: [
      {
        filename: 'Component.svelte',
        languageOptions: svelteLanguageOptions,
        code: '<script lang="ts">\ncall();\n\nconst value = 1;\n</script>',
      },
      {
        filename: 'Component.svelte',
        languageOptions: svelteLanguageOptions,
        code: '<script lang="ts">\nfirst();\nsecond();\n</script>',
      },
    ],
    invalid: [
      {
        filename: 'Component.svelte',
        languageOptions: svelteLanguageOptions,
        code: '<script lang="ts">\ncall();\nconst value = 1;\n</script>',
        output: '<script lang="ts">\ncall();\n\nconst value = 1;\n</script>',
        errors: [{messageId: 'blankLine'}],
      },
      {
        filename: 'Component.svelte',
        languageOptions: svelteLanguageOptions,
        code: '<script lang="ts">\nvalue = 1;\nhandler?.();\n</script>',
        output: '<script lang="ts">\nvalue = 1;\n\nhandler?.();\n</script>',
        errors: [{messageId: 'blankLine'}],
      },
    ],
  },
);
