import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Scope to the TypeScript sources. Without this the default glob also
    // matches `dist/tests/*.test.js` from a prior build, and those copies
    // resolve the agent binary relative to `dist/` instead of the project root.
    include: ["tests/**/*.test.ts"],
    // The e2e suite spawns a subprocess and cancels mid-stream; give it room.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      provider: "v8",
      // Product code only: `tests/helpers` are fixtures written to be driven,
      // and counting them would move the numbers for reasons that have nothing
      // to do with what ships. `bin/` is left out for the opposite reason —
      // the e2e suite runs it, but as a separate process whose V8 coverage
      // never reaches this report, so it would always read 0%.
      include: ["src/**"],
      reporter: ["text", "lcov"],
      // Keep coverage thresholds high enough to catch regressions without
      // making incidental gaps block CI.
      thresholds: {
        statements: 95,
        branches: 95,
        functions: 95,
        lines: 95,
      },
    },
  },
});
