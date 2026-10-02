import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: [
        '**/*.test.ts',
        // The muster-config CLI is exercised end to end by make validate-config and check-json-schema.
        'src/cli.ts',
      ],
      reporter: ['text-summary'],
      // Floors, not targets: set to the measured level so a change that drops coverage fails
      // make ci. Raise them when coverage improves; never lower them to make a change pass.
      thresholds: { statements: 92, branches: 86, functions: 99, lines: 95 },
    },
  },
});
