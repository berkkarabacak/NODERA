import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.spec.ts"],
    exclude: ["tests/fixtures/**"],
    environment: "node",
    reporters: ["verbose"],
    passWithNoTests: false,
  },
});
