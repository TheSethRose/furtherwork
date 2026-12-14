import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "tests/db/**/*.test.ts",
      "tests/agents/**/*.test.ts",
      "tests/fixtures/**/*.test.ts",
      "tests/recovery/**/*.test.ts",
      "tests/security/**/*.test.ts",
      "tests/load/**/*.test.ts",
    ],
    fileParallelism: false,
    allowOnly: false,
    passWithNoTests: false,
  },
});
