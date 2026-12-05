import Module, { createRequire } from 'node:module';
import { defineConfig } from 'eslint/config';
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

/*
 * typescript-eslint reads TypeScript with TypeScript's own parser, through its
 * JavaScript API. TypeScript 7, which builds and checks this project, is the
 * native compiler and has no such API yet, so typescript-eslint gets
 * TypeScript 6 (the devDependency typescript-6): every require('typescript')
 * made while ESLint runs resolves to it. Only parsing uses it; the rules below
 * need no type information.
 */
const require = createRequire(import.meta.url);
const typescript6 = require.resolve('typescript-6');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return resolveFilename.call(this, request === 'typescript' ? typescript6 : request, ...rest);
};
const { default: tseslint } = await import('typescript-eslint');

export default defineConfig(
  { ignores: ['dist/', 'coverage/', 'node_modules/', 'plugins/', 'deploy/', 'docs/', 'data/'] },
  // A disable comment that no longer silences anything is an error: it goes, or the code it excused is back.
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // Arguments and variables named with a leading underscore are unused on purpose; so are caught errors.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      // Names, file names and SQL are checked for control characters on purpose, with ranges such as [\u0000-\u001f].
      'no-control-regex': 'off',
      // A byte order mark written as it is, in a pattern that strips it or a file that starts with it, is meant.
      'no-irregular-whitespace': ['error', { skipStrings: true, skipRegExps: true, skipTemplates: true }],
    },
  },
  {
    files: ['src/**/*.ts', 'test/**/*.ts', 'e2e/**/*.ts', '*.config.{js,ts}'],
    languageOptions: { globals: globals.node },
  },
  {
    // The web app, and its tests, which run in a browser-like document.
    files: ['web/**/*.{ts,tsx}', 'test/web/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      // useLoad(load, deps) takes its dependencies like useCallback: they are checked the same way.
      'react-hooks/exhaustive-deps': ['error', { additionalHooks: '^useLoad$' }],
    },
  },
);
