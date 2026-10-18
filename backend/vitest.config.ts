import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['**/*.test.ts'],
      reporter: ['text-summary'],
      // Floors, not targets: set to the measured level so a change that drops coverage fails
      // make ci. Raise them when coverage improves; never lower them to make a change pass.
      thresholds: { statements: 88, branches: 79, functions: 83, lines: 90 },
    },
  },
});
