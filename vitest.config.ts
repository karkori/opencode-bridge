import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts", "ui/**/*.ts"],
      exclude: ["src/index.ts", "src/opencode/types.ts", "ui/types.ts", "**/*.d.ts"],
      reporter: ["text", "lcov"],
      // Thresholds are only enforced when running `vitest --coverage`.
      thresholds: {
        lines: 70,
        functions: 70,
        statements: 70,
        branches: 60,
      },
    },
  },
});
