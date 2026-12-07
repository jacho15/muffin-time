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

/** Rows of one store of the app's local IndexedDB (the data stores and the outbox). */
function localRows<T = Record<string, unknown>>(page: Page, store: string) {
  return page.evaluate(
    store =>
      new Promise<unknown[]>(resolve => {
        const open = indexedDB.open('muffin-time')
        open.onerror = () => resolve([])
        open.onsuccess = () => {
          const db = open.result
          if (!db.objectStoreNames.contains(store)) return resolve([])
          const all = db.transaction(store).objectStore(store).getAll()
          all.onsuccess = () => resolve(all.result)
          all.onerror = () => resolve([])
        }
      }),
    store,
  ) as Promise<T[]>
}

type OutboxRow = { op: string; table: string; row_id: string; payload: Record<string, unknown> }
type SentWrite = { method: string; pathname: string; search: string; body: Record<string, unknown> | null }

test('writes made offline show at once, survive a reload and reach Supabase when the network returns', async ({
  page,
  context,
}) => {
  const data = fixtures()
  const base = { user_id: USER_ID, created_at: '2026-01-01T00:00:00Z' }
  const today = new Date().toISOString().slice(0, 10)
  data.todos.push({
    ...base,
    id: 'todo-2',
    title: 'Delete me offline',
    description: null,
    due_date: today,
    completed: false,
    type: null,
    status: null,
    course: null,
    recurrence: null,
    recurrence_until: null,
    position: 1,
  })
  let blocked = false
  const sent: SentWrite[] = []

  // A tiny fake PostgREST: reads return `data`, and writes change it, so a refetch shows what was sent.
  await context.route(`${SUPABASE_URL}/**`, route => {
    const request = route.request()
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
      'access-control-allow-methods': '*',
    }
    if (blocked) return route.abort('internetdisconnected')
    const method = request.method()
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const { pathname, searchParams, search } = new URL(request.url())
    const table = pathname.match(/^\/rest\/v1\/(\w+)$/)?.[1]
    if (table && method === 'GET') return route.fulfill({ json: data[table] ?? [], headers: cors })
    if (table) {
      const body = request.postDataJSON() as Record<string, unknown> | null
      sent.push({ method, pathname, search, body })
      const rows = (data[table] ??= []) as Record<string, unknown>[]
      const id = searchParams.get('id')?.replace(/^eq\./, '')
      if (method === 'POST' && body) {
        for (const row of [body].flat() as Record<string, unknown>[]) {
          const existing = rows.find(r => r.id === row.id)
          if (existing) Object.assign(existing, row)
          else rows.push({ ...base, ...row })
        }
      } else if (method === 'PATCH' && body) {
        Object.assign(rows.find(r => r.id === id) ?? {}, body)
      } else if (method === 'DELETE') {
        data[table] = rows.filter(r => r.id !== id)
      }
      return route.fulfill({ status: method === 'POST' ? 201 : 204, headers: cors })
    }
    if (pathname === '/auth/v1/user') return route.fulfill({ json: USER, headers: cors })
    return route.fulfill({ json: {}, headers: cors })
  })

  await context.addInitScript(
    ([key, value]) => {
      if (!sessionStorage.getItem('e2e-seeded')) {
        localStorage.setItem(key, value)
        sessionStorage.setItem('e2e-seeded', '1')
      }
    },
    [AUTH_STORAGE_KEY, JSON.stringify(fakeSession(Math.floor(Date.now() / 1000) + 3600))],
  )

  // Online first: load the tasks screen so the local copy and the service worker are ready.
  await page.goto('/tasks')
  await expect(page.getByText('Buy lab notebook').first()).toBeVisible()
  await expect(page.getByText('Delete me offline').first()).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)
  await expect.poll(() => localRowCount(page, 'todos')).toBe(2)

  blocked = true
  await context.setOffline(true)

  // Create, edit and delete through the real UI. Each must show at once, with no network.
  await page.getByRole('button', { name: 'Add Todo' }).click()
  await page.getByPlaceholder('Untitled todo').fill('Created offline')
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Created offline').first()).toBeVisible()

  await page.getByText('Buy lab notebook').first().dblclick()
  await page.getByPlaceholder('Untitled todo').fill('Renamed offline')
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Renamed offline').first()).toBeVisible()
  await expect(page.getByText('Buy lab notebook')).toHaveCount(0)

  await page.getByText('Delete me offline').first().dblclick()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Delete me offline')).toHaveCount(0)

  // The three writes wait in the outbox, in order. The new row has a client-made id.
  await expect
    .poll(() => localRows<OutboxRow>(page, 'outbox').then(rows => rows.map(r => r.op)))
    .toEqual(['insert', 'update', 'delete'])
  const [insertEntry, updateEntry, deleteEntry] = await localRows<OutboxRow>(page, 'outbox')
  const newId = insertEntry.row_id
  expect(newId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  expect(insertEntry.payload).toMatchObject({ id: newId, user_id: USER_ID, title: 'Created offline' })
  expect(updateEntry).toMatchObject({ row_id: 'todo-1', payload: { title: 'Renamed offline' } })
  expect(deleteEntry).toMatchObject({ row_id: 'todo-2' })

  // Reload while still offline: everything persists, nothing is sent, no error toast.
  await page.reload()
  await expect(page.getByText('Created offline').first()).toBeVisible()
  await expect(page.getByText('Renamed offline').first()).toBeVisible()
  await expect(page.getByText('Delete me offline')).toHaveCount(0)
  await expect(page.getByText(/was undone|couldn't save/i)).toHaveCount(0)
  expect(await localRows(page, 'outbox')).toHaveLength(3)
  expect(sent).toEqual([])

  // Back online: the engine sends the three writes in order, then the screen refetches.
  blocked = false
  await context.setOffline(false)
  await expect.poll(() => sent.length).toBe(3)
  await expect.poll(() => localRows(page, 'outbox')).toHaveLength(0)

  const [post, patch, remove] = sent
  expect(post).toMatchObject({ method: 'POST', pathname: '/rest/v1/todos' })
  expect(post.search).toContain('on_conflict=id')
  expect(post.body).toMatchObject({ id: newId, user_id: USER_ID, title: 'Created offline' })
  expect(patch).toMatchObject({ method: 'PATCH', search: '?id=eq.todo-1', body: { title: 'Renamed offline' } })
  expect(remove).toMatchObject({ method: 'DELETE', search: '?id=eq.todo-2' })

  // The server state now matches the screen, and a fresh load shows the same data.
  expect((data.todos as { title: string }[]).map(t => t.title).sort()).toEqual(['Created offline', 'Renamed offline'])
  await expect(page.getByText('Created offline').first()).toBeVisible()
  await expect(page.getByText('Renamed offline').first()).toBeVisible()
  await expect(page.getByText('Delete me offline')).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('Created offline').first()).toBeVisible()
  await expect(page.getByText('Renamed offline').first()).toBeVisible()
  await expect(page.getByText('Delete me offline')).toHaveCount(0)
})

test('a subject and a session made offline show at once, survive a reload and reach Supabase in order', async ({
  page,
  context,
}) => {
  const data = fixtures()
  const base = { user_id: USER_ID, created_at: '2026-01-01T00:00:00Z' }
  let blocked = false
  const sent: SentWrite[] = []

  // The same tiny fake PostgREST as above: reads return `data`, writes change it and are recorded.
  await context.route(`${SUPABASE_URL}/**`, route => {
    const request = route.request()
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
      'access-control-allow-methods': '*',
    }
    if (blocked) return route.abort('internetdisconnected')
    const method = request.method()
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const { pathname, searchParams, search } = new URL(request.url())
    const table = pathname.match(/^\/rest\/v1\/(\w+)$/)?.[1]
    if (table && method === 'GET') return route.fulfill({ json: data[table] ?? [], headers: cors })
    if (table) {
      const body = request.postDataJSON() as Record<string, unknown> | null
      sent.push({ method, pathname, search, body })
      const rows = (data[table] ??= []) as Record<string, unknown>[]
      const id = searchParams.get('id')?.replace(/^eq\./, '')
      if (method === 'POST' && body) {
        for (const row of [body].flat() as Record<string, unknown>[]) {
          const existing = rows.find(r => r.id === row.id)
          if (existing) Object.assign(existing, row)
          else rows.push({ ...base, ...row })
        }
      } else if (method === 'PATCH' && body) {
        Object.assign(rows.find(r => r.id === id) ?? {}, body)
      } else if (method === 'DELETE') {
        data[table] = rows.filter(r => r.id !== id)
      }
      return route.fulfill({ status: method === 'POST' ? 201 : 204, headers: cors })
    }
    if (pathname === '/auth/v1/user') return route.fulfill({ json: USER, headers: cors })
    return route.fulfill({ json: {}, headers: cors })
  })

  await context.addInitScript(
    ([key, value]) => {
      if (!sessionStorage.getItem('e2e-seeded')) {
        localStorage.setItem(key, value)
        sessionStorage.setItem('e2e-seeded', '1')
      }
    },
    [AUTH_STORAGE_KEY, JSON.stringify(fakeSession(Math.floor(Date.now() / 1000) + 3600))],
  )

  // The indicator is a polite live region; other status regions (update prompt) are not about syncing.
  const indicator = page.getByRole('status').filter({ hasText: /offline|syncing|sync problem/i })
  const recentSessions = page.locator('.glass-panel', { hasText: 'Recent Sessions' })

  // Online first: load the focus screen so the local copy and the service worker are ready.
  await page.goto('/focus')
  await expect(page.getByText('Organic Chemistry').first()).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)
  await expect.poll(() => localRowCount(page, 'subjects')).toBe(2)
  await expect(indicator).toHaveCount(0)

  blocked = true
  await context.setOffline(true)
  await expect(indicator).toHaveText(/^Offline$/)

  // Create a subject and log a manual session on it, both with no network.
  await page.getByRole('button', { name: 'Add subject' }).click()
  await page.getByPlaceholder('Subject name').fill('Offline Physics')
  await page.getByPlaceholder('Subject name').press('Enter')
  await expect(page.getByText('Offline Physics').first()).toBeVisible()

  await page.getByTitle('Drag to reorder, click to select').filter({ hasText: 'Offline Physics' }).click()
  await page.getByRole('button', { name: 'Add session' }).click()
  await page.getByRole('button', { name: 'Add Session', exact: true }).click()
  await expect(recentSessions).toContainText('Offline Physics')
  await expect(recentSessions).toContainText('60m')

  await expect(indicator).toHaveText('Offline · 2 changes waiting')
  const queued = await localRows<OutboxRow>(page, 'outbox')
  expect(queued.map(e => `${e.op}:${e.table}`)).toEqual(['insert:subjects', 'insert:focus_sessions'])
  const subjectId = queued[0].row_id
  const sessionId = queued[1].row_id
  expect(queued[1].payload).toMatchObject({ id: sessionId, user_id: USER_ID, subject_id: subjectId })

  // Reload while still offline: both are still there, nothing was sent.
  await page.reload()
  await expect(page.getByText('Offline Physics').first()).toBeVisible()
  await expect(recentSessions).toContainText('Offline Physics')
  await expect(indicator).toHaveText('Offline · 2 changes waiting')
  await expect(page.getByText(/was undone|couldn't save/i)).toHaveCount(0)
  expect(sent).toEqual([])

  // Back online: the subject goes first, then the session that points at it, and the indicator goes away.
  blocked = false
  await context.setOffline(false)
  await expect.poll(() => sent.length).toBe(2)
  const [subjectWrite, sessionWrite] = sent
  expect(subjectWrite).toMatchObject({ method: 'POST', pathname: '/rest/v1/subjects' })
  expect(subjectWrite.body).toMatchObject({ id: subjectId, user_id: USER_ID, name: 'Offline Physics' })
  expect(sessionWrite).toMatchObject({ method: 'POST', pathname: '/rest/v1/focus_sessions' })
  expect(sessionWrite.body).toMatchObject({ id: sessionId, subject_id: subjectId, duration_seconds: 3600 })
  await expect.poll(() => localRows(page, 'outbox')).toHaveLength(0)
  await expect(indicator).toHaveCount(0)
  await expect(page.getByText('Offline Physics').first()).toBeVisible()
  await expect(recentSessions).toContainText('Offline Physics')
})
