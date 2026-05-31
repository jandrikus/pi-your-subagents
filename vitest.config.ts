import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 300_000, // 5 minutes — initial prompt + background scout + followUp turn
    hookTimeout: 60_000,
    globals: true,
  },
});
