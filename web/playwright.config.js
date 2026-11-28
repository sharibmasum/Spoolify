import { defineConfig, devices } from "@playwright/test";

const webUrl = "http://127.0.0.1:5174";
const mockUrl = "http://127.0.0.1:4001";

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  expect: { timeout: 20_000 },
  workers: 1,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: webUrl,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "npm run mock",
      cwd: "../server",
      url: `${mockUrl}/api/jobs`,
      env: { MOCK_PORT: "4001", SPOOLIFY_DB: ":memory:" },
    },
    {
      command: "npm run dev -- --host 127.0.0.1 --port 5174 --strictPort",
      url: webUrl,
      env: { API_PROXY_TARGET: mockUrl },
    },
  ],
});