/**
 * ESLint 9 flat configuration (replaces the legacy `eslintConfig` block in
 * package.json). Rule set is unchanged: react + react-hooks + typescript-eslint
 * recommended presets with the project's existing overrides.
 */

const tsParser = require('@typescript-eslint/parser');
const tsPlugin = require('@typescript-eslint/eslint-plugin');
const react = require('eslint-plugin-react');
const reactHooks = require('eslint-plugin-react-hooks');
const i18next = require('eslint-plugin-i18next');

module.exports = [
  {
    ignores: ['build/**', 'node_modules/**', 'coverage/**', 'playwright-report/**', 'test-results/**'],
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    settings: {
      react: { version: 'detect' },
    },
    plugins: {
      react,
      'react-hooks': reactHooks,
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      ...react.configs.recommended.rules,
      ...react.configs['jsx-runtime'].rules,
      ...reactHooks.configs.recommended.rules,
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-empty-object-type': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          vars: 'all',
          args: 'after-used',
          caughtErrors: 'none',
          ignoreRestSiblings: true,
        },
      ],
      'react/no-unescaped-entities': 'off',
      // Without it the character of the icon font becomes part of the accessible name.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'JSXOpeningElement[name.name="i"]:not(:has(JSXAttribute[name.name="aria-hidden"]))',
          message: 'Icons are decorative: add aria-hidden="true" and name the control with text or aria-label.',
        },
      ],
    },
  },
  {
    // Every text a person reads goes through t(); tests assert on the English one.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', 'src/test-utils/**'],
    plugins: {
      i18next,
    },
    rules: {
      'i18next/no-literal-string': [
        'error',
        {
          // 'jsx-only' checks both JSX text nodes and JSX attribute string
          // values (the project default 'jsx-text-only' would skip
          // attributes like `title`/`aria-label` entirely).
          mode: 'jsx-only',
          words: {
            // Same shallow-merge caveat as `jsx-attributes` below: the
            // plugin's own defaults (punctuation-only strings, ALL_CAPS
            // constants, emoji — HTML entities deliberately dropped rather
            // than reaching into the plugin's internal module path) are
            // repeated here so they aren't lost, plus CSS custom properties
            // and bare numeric/unit tokens, which also aren't user-facing
            // copy. Patterns are auto-anchored (`^...$`) by the plugin, so
            // these match the whole string, not a substring.
            exclude: [
              '[0-9!-/:-@[-`{-~]+',
              '[A-Z_-]+',
              /^\p{Emoji}+$/u,
              // Separators and signs, then codes: `startDate`, `org_unit`, `auth.signIn`.
              '[\\s–—·×]+',
              '[a-z]+([A-Z][a-z]*)+',
              '[a-z]+([._][a-zA-Z]+)+',
              '--[\\w-]+',
              '[\\d.]+(px|rem|em|%|vh|vw)?',
            ],
          },
          callees: {
            // Same shallow-merge caveat again: the plugin's own default
            // exclude list (`t`, `i18n(ext)?`, `require`, DOM/event-bus
            // calls) must be repeated here or it's lost. Added on top:
            // React Hook Form's `register('fieldName')` — the string
            // argument is a form field key, not prose, so it's never a
            // translation candidate.
            exclude: [
              'i18n(ext)?',
              't',
              'require',
              'addEventListener',
              'removeEventListener',
              'postMessage',
              'getElementById',
              'dispatch',
              'commit',
              'includes',
              'indexOf',
              'endsWith',
              'startsWith',
              'register',
            ],
          },
          'jsx-attributes': {
            // The plugin merges this whole `jsx-attributes` object over its
            // defaults (a shallow spread), so its own default excludes
            // (className, styleName, style, type, key, id, width, height)
            // must be repeated here explicitly or they're lost. Added on
            // top: react-router's `to` (a route path, not prose, and not
            // covered by the plugin's separate built-in skip for native-DOM
            // -tag attributes because `Link` is a component, not a DOM tag),
            // `ExportCsvLink`'s `path` (an API route, same reasoning as
            // `to`), `EmptyState`'s `icon` (a Bootstrap Icons class name, not
            // prose), `Dropdown`'s `toggleClassName` and `Modal`'s
            // `dialogClassName` (CSS classes, the same reasoning as `className`),
            // `PasswordField`'s `autoComplete` (a browser token), `value` (what
            // a form sends), and
            // Bootstrap's `data-bs-*` hooks.
            exclude: [
              'className',
              'styleName',
              'style',
              'type',
              'key',
              'id',
              'width',
              'height',
              'to',
              'path',
              'icon',
              'toggleClassName',
              'dialogClassName',
              'autoComplete',
              'value',
              'data-bs-.*',
            ],
          },
        },
      ],
    },
  },
];
