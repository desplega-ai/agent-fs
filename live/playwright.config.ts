import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "./tests",
  retries: process.env.CI ? 2 : 0,
  use: {
    baseURL: "http://127.0.0.1:4173",
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      // A spec that loads Monaco without serveMonaco fails every time, not when the CDN is slow.
      args: ["--host-resolver-rules=MAP cdn.jsdelivr.net ~NOTFOUND"],
    },
  },
  webServer: {
    command: "node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4173",
    url: "http://127.0.0.1:4173",
  },
})
