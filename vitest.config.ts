import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "tests/unit/**/*.test.ts",
      "tests/contracts/**/*.test.ts",
      "tests/distribution/**/*.test.ts",
      "scripts/**/*.test.ts",
      "packages/*/src/**/*.test.ts",
      "apps/*/{src,app}/**/*.test.ts",
    ],
    allowOnly: false,
    passWithNoTests: false,
  },
});
