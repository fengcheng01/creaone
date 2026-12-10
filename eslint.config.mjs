import tsParser from '@typescript-eslint/parser';

export default [
  { ignores: ['electron/dist/', 'renderer/dist/'] },
  {
    files: ['**/*.{ts,tsx,cts}'],
    languageOptions: { parser: tsParser },
  },
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx,cts}'],
    rules: {
      'no-constant-binary-expression': 'error',
      'no-debugger': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-self-assign': 'error',
      'no-sparse-arrays': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
    },
  },
];
