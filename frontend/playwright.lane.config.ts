import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /lane\d+-.*\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: {
    timeout: 15_000,
  },
  use: {
    actionTimeout: 12_000,
    navigationTimeout: 15_000,
  },
  outputDir: path.join(os.tmpdir(), "berth-lane-884ac3de", "playwright-results"),
  reporter: [["list"]],
});
