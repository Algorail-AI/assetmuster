import { defineConfig } from 'vitest/config';

// The web interface is plain static files: index.html, one script bundle, one stylesheet, and
// a config.json that the deployment writes beside them. Nothing is fetched from another host
// except the API and the sign-in service, which config.json names.
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // Hashed file names, so CloudFront can cache them for a year; index.html is not cached.
    assetsDir: 'assets',
  },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/main.tsx'],
      reporter: ['text-summary'],
      // Floors, not targets: set to the measured level so a change that drops coverage fails
      // make ci. Raise them when coverage improves; never lower them to make a change pass.
      thresholds: { statements: 93, branches: 87, functions: 90, lines: 94 },
    },
  },
});
