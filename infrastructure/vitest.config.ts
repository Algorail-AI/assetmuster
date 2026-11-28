import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['test/global-setup.ts'],
    include: ['test/**/*.test.ts'],
    // A synth with cdk-nag takes seconds on a quiet machine and can pass ten on a busy one. Most
    // suites synthesize in a beforeAll hook, whose own limit defaults to 10 seconds, so both get
    // the same minute.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['lib/**'],
      exclude: ['**/*.test.ts'],
      reporter: ['text-summary'],
      // Floors, not targets: set to the measured level so a change that drops coverage fails
      // make ci. Raise them when coverage improves; never lower them to make a change pass.
      thresholds: { statements: 97, branches: 86, functions: 100, lines: 97 },
    },
  },
});
