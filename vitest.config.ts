import { defineConfig } from "vitest/config";

const includeFork = process.env.RUN_FORK_TESTS === "true";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: includeFork ? ["node_modules/**"] : ["node_modules/**", "test/fork/**"]
  }
});
