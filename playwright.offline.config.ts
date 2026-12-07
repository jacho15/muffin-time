import { defineConfig, devices } from '@playwright/test'

const PORT = 4174

// The service worker only exists in the production build, so this config serves
// `vite build` output with `vite preview` and runs only the offline spec.
export default defineConfig({
  testDir: 'e2e',
  testMatch: 'offline.spec.ts',
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npm run build && npm run preview -- --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
    // Same placeholders as playwright.config.ts: never touches a real Supabase project.
    env: {
      VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
      VITE_SUPABASE_ANON_KEY: 'e2e-placeholder-anon-key',
    },
  },
})
