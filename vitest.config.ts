import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Turns the robots.txt check off before each test (tests/setup.ts); the robots tests turn it on.
    setupFiles: ['./tests/setup.ts'],
  },
});
