import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/browser",
  timeout: 60_000,
  expect: { timeout: 12_000 },
  workers: 1,
  use: {
    browserName: "chromium",
    launchOptions: { executablePath: process.env.WH_CHROMIUM },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
});
