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
      // The suite covers every statement, branch, and function; keep high
      // thresholds so new untested paths don't land quietly.
      thresholds: {
        statements: 100,
        branches: 99.9,
        functions: 100,
        lines: 100,
      },
    },
  },
});
