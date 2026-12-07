import { expect, test, type Page } from '@playwright/test'

test('app shell loads and reloads with no network after one online visit', async ({ page, context }) => {
  await page.goto('/')
  await expect(page.getByRole('button', { name: /try as a guest/i })).toBeVisible()

  // Wait until the service worker is active and controlling this page.
  await page.evaluate(() => navigator.serviceWorker.ready)
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)

  await context.setOffline(true)

  await page.reload()
  await expect(page.getByRole('button', { name: /try as a guest/i })).toBeVisible()

  // Direct navigation to a non-root path is served by the precached index.html.
  await page.goto('/calendar')
  await expect(page.getByRole('button', { name: /try as a guest/i })).toBeVisible()
})

// Placeholder Supabase host from playwright.offline.config.ts. supabase-js keys its
// stored session as `sb-<first label of the host>-auth-token`, so the project ref is "127".
const SUPABASE_URL = 'http://127.0.0.1:54321'
const AUTH_STORAGE_KEY = 'sb-127-auth-token'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const USER = {
  id: USER_ID,
  aud: 'authenticated',
  role: 'authenticated',
  email: 'offline-e2e@example.com',
  app_metadata: {},
  user_metadata: {},
  created_at: '2026-01-01T00:00:00Z',
}

function fakeSession(expiresAt: number) {
  const jwt = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.e2e`
  return {
    access_token: jwt({ sub: USER_ID, role: 'authenticated', exp: expiresAt }),
    refresh_token: 'e2e-refresh-token',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: expiresAt,
    user: USER,
  }
}

function fixtures() {
  const now = new Date()
  const today = now.toISOString().slice(0, 10)
  const base = { user_id: USER_ID, created_at: '2026-01-01T00:00:00Z' }
  return {
    calendars: [{ ...base, id: 'cal-1', name: 'Personal', color: '#8b5cf6', visible: true }],
    events: [
      {
        ...base,
        id: 'ev-1',
        calendar_id: 'cal-1',
        title: 'Offline Dentist Visit',
        description: null,
        start_time: `${today}T15:00:00Z`,
        end_time: `${today}T16:00:00Z`,
        recurrence: null,
        recurrence_until: null,
      },
    ],
    subjects: [
      { ...base, id: 'sub-1', name: 'Organic Chemistry', color: '#ef4444', archived: false, position: 0 },
      { ...base, id: 'sub-2', name: 'Linear Algebra', color: '#3b82f6', archived: false, position: 1 },
    ],
    todos: [
      {
        ...base,
        id: 'todo-1',
        title: 'Buy lab notebook',
        description: null,
        due_date: today,
        completed: false,
        type: null,
        status: null,
        course: null,
        recurrence: null,
        recurrence_until: null,
        position: 0,
      },
    ],
    user_settings: [
      {
        ...base,
        id: 'set-1',
        timer_mode: 'stopwatch',
        pomodoro_focus_minutes: 25,
        pomodoro_short_break_minutes: 5,
        pomodoro_long_break_minutes: 15,
        pomodoro_cycles: 4,
        period_tracker_enabled: false,
        gym_routine_enabled: false,
        cycle_last_notified_phase: null,
        cycle_last_notified_on: null,
        budget_monthly: null,
        gym_routine: null,
      },
    ],
  } as Record<string, unknown[]>
}

/** Counts rows in one store of the app's local IndexedDB. */
function localRowCount(page: Page, table: string) {
  return page.evaluate(
    table =>
      new Promise<number>(resolve => {
        const open = indexedDB.open('muffin-time')
        open.onerror = () => resolve(-1)
        open.onsuccess = () => {
          const db = open.result
          if (!db.objectStoreNames.contains(table)) return resolve(-1)
          const count = db.transaction(table).objectStore(table).count()
          count.onsuccess = () => resolve(count.result)
          count.onerror = () => resolve(-1)
        }
      }),
    table,
  )
}

// Fixture event times are written in UTC; keep the browser in UTC so "today" matches.
test.use({ timezoneId: 'UTC' })

test('data screens render from the local copy with no network', async ({ page, context }) => {
  const data = fixtures()
  let blocked = false

  await context.route(`${SUPABASE_URL}/**`, route => {
    const request = route.request()
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
      'access-control-allow-methods': '*',
    }
    if (blocked) return route.abort('internetdisconnected')
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const { pathname } = new URL(request.url())
    const table = pathname.match(/^\/rest\/v1\/(\w+)$/)?.[1]
    if (table && request.method() === 'GET') return route.fulfill({ json: data[table] ?? [], headers: cors })
    if (pathname === '/auth/v1/user') return route.fulfill({ json: USER, headers: cors })
    return route.fulfill({ json: {}, headers: cors })
  })

  // A signed-in session whose access token is valid for another hour.
  const validSession = fakeSession(Math.floor(Date.now() / 1000) + 3600)
  await context.addInitScript(
    ([key, value]) => {
      // Seed once; later page loads must see whatever the app and the test left behind.
      if (!sessionStorage.getItem('e2e-seeded')) {
        localStorage.setItem(key, value)
        sessionStorage.setItem('e2e-seeded', '1')
      }
    },
    [AUTH_STORAGE_KEY, JSON.stringify(validSession)],
  )

  // Online: visit each data screen so every table is fetched and copied locally.
  await page.goto('/events')
  await expect(page.getByText('Offline Dentist Visit').first()).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)

  await page.goto('/focus')
  await expect(page.getByText('Organic Chemistry').first()).toBeVisible()
  await expect(page.getByText('Linear Algebra').first()).toBeVisible()

  await page.goto('/tasks')
  await expect(page.getByText('Buy lab notebook').first()).toBeVisible()

  for (const [table, count] of [
    ['events', 1],
    ['subjects', 2],
    ['todos', 1],
    ['calendars', 1],
  ] as const) {
    await expect.poll(() => localRowCount(page, table), { message: `local ${table}` }).toBe(count)
  }

  // Offline: the network is gone and the stored access token has expired, so
  // supabase-js cannot refresh it. The app must still open from its local copy.
  blocked = true
  await context.setOffline(true)
  await page.evaluate(
    ([key, value]) => localStorage.setItem(key, value),
    [AUTH_STORAGE_KEY, JSON.stringify(fakeSession(Math.floor(Date.now() / 1000) - 60))],
  )

  await page.goto('/events')
  await expect(page.getByText('Offline Dentist Visit').first()).toBeVisible()

  await page.goto('/focus')
  await expect(page.getByText('Organic Chemistry').first()).toBeVisible()
  await expect(page.getByText('Linear Algebra').first()).toBeVisible()

  await page.goto('/tasks')
  await expect(page.getByText('Buy lab notebook').first()).toBeVisible()

  // Still signed in, and no "couldn't load" toast while offline.
  await expect(page).toHaveURL(/\/tasks$/)
  await expect(page.getByText(/couldn't load your latest data/i)).toHaveCount(0)
})
