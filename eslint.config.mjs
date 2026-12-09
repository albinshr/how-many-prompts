import js from '@eslint/js';
import globals from 'globals';

const securityRules = {
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-script-url': 'error',
  // Deliberate `catch {}` is the codebase's non-blocking error style.
  'no-empty': ['error', { allowEmptyCatch: true }],
};

export default [
  { ignores: ['**/node_modules/**', '**/.wrangler/**', '.devin/**', '.prefixer/**', 'design/**'] },
  js.configs.recommended,
  {
    files: ['cli/**/*.mjs', 'scripts/**/*.mjs', 'shared/**/*.mjs', 'eslint.config.mjs'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: securityRules,
  },
  {
    files: ['server/**/*.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
        caches: 'readonly',
        fetch: 'readonly',
        Request: 'readonly',
        Response: 'readonly',
        Headers: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        TextDecoder: 'readonly',
        TextEncoder: 'readonly',
        crypto: 'readonly',
      },
    },
    rules: securityRules,
  },
];
