import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
  },
  {
    // Pages and components reach trip data only through the `offline` facade.
    files: ['src/pages/**/*.{ts,tsx}', 'src/components/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/offline/store',
                '**/offline/sync',
                '**/offline/session',
                '**/offline/env',
                '**/offline/store.ts',
                '**/offline/sync.ts',
                '**/offline/session.ts',
                '**/offline/env.ts',
              ],
              message: 'Import from the offline facade (lib/offline) instead.',
            },
            {
              group: ['**/offline', '**/offline/index', '**/offline/index.ts'],
              importNames: ['createOffline'],
              message: 'Pages and components use the `offline` instance, not createOffline.',
            },
          ],
        },
      ],
    },
  },
])
