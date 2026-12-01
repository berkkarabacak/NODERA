import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: process.env.PLAYWRIGHT_JSON
    ? [["json", { outputFile: process.env.PLAYWRIGHT_JSON }]]
    : [["list"]],
  use: {
    baseURL: process.env.WEB_ORIGIN ?? "http://127.0.0.1:3000",
    viewport: { width: 1440, height: 960 },
    headless: true,
    video: { mode: "on", size: { width: 1440, height: 960 } },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    launchOptions: { slowMo: Number(process.env.DEMO_SLOW_MO ?? 80) },
  },
  outputDir: process.env.PLAYWRIGHT_OUTPUT ?? "artifacts/playwright",
});
