import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // .claude/worktrees: agent worktrees, each a whole checkout of its own (gitignored).
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/cdk.out/**',
      '**/coverage/**',
      '.claude/worktrees/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
