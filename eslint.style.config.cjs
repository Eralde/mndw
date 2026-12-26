'use strict';

const stylistic = require('@stylistic/eslint-plugin');
const svelteParser = require('svelte-eslint-parser');
const tseslint = require('typescript-eslint');
const {callArgumentLayoutPlugin, callAssignmentPaddingEntries} = require('./tooling/eslint/style-rules.cjs');

const plugins = {
  '@stylistic': stylistic,
  local: callArgumentLayoutPlugin,
};

const rules = {
  '@stylistic/padding-line-between-statements': ['error', ...callAssignmentPaddingEntries],
  'local/array-object-layout': 'error',
  'local/call-argument-layout': 'error',
};

const svelteRules = {
  ...rules,
  'local/svelte-script-padding': 'error',
};

module.exports = [
  {
    ignores: [
      'frontend/host/scripts/templates/**',
      'tooling/cli/templates/**',
      'tooling/cli/fixtures/**',
      '**/dist/**',
      'out/**',
      '**/.svelte-kit/**',
      'docs/plugin-author/.vitepress/cache/**',
      'frontend/host/dist-dev-host/**',
      'tooling/cli/host-dev/**',
      'frontend/sdk/src/tokens.ts',
    ],
  },
  {
    linterOptions: {
      noInlineConfig: true,
    },
  },
  {
    files: ['**/*.{ts,mts}'],
    languageOptions: {
      parser: tseslint.parser,
      sourceType: 'module',
    },
    plugins,
    rules,
  },
  {
    files: ['**/*.svelte'],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        parser: tseslint.parser,
      },
    },
    plugins,
    rules: svelteRules,
  },
];
