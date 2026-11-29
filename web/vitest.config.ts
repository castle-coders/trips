import { defineConfig } from 'vitest/config'

// Test harness (QA-owned). See test/setup.ts for the storage stubs.
// Vitest reads this file instead of vite.config.ts, so the React, Tailwind and PWA plugins
// are not loaded. Tests run in Node: no DOM, no component rendering, no service worker.
export default defineConfig({
  // The two build-time globals declared in src/vite-env.d.ts. Fixed values, so no git call.
  define: {
    __APP_VERSION__: JSON.stringify('test'),
    __SW_ENABLED__: JSON.stringify(false),
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
  },
})
