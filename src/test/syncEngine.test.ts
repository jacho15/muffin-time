import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as localDb from '../lib/localDb'
import { queryCache } from '../lib/tableCache'

type Call = {
  table: string
  op: 'upsert' | 'update' | 'delete' | 'delete_where'
  payload?: Record<string, unknown>
  opts?: { onConflict?: string }
  col?: string
  val?: string
  filters?: Record<string, string>
}
type Result = { error: { message: string; code?: string } | null; status?: number }

const mocks = vi.hoisted(() => ({
  calls: [] as unknown[],
  respond: undefined as unknown as (call: unknown) => Result | Promise<Result>,
  getSession: undefined as unknown as () => Promise<{ data: { session: unknown } }>,
  sessionCalls: 0,
}))

vi.mock('../lib/supabase', () => {
  // Like a supabase-js query builder: awaitable, with abortSignal(). An aborted request rejects.
  const run = (call: unknown) => {
    mocks.calls.push(call)
    const answer = Promise.resolve(mocks.respond(call))
    let signal: AbortSignal | undefined
    const builder = {
      abortSignal(value: AbortSignal) {
        signal = value
        return builder
      },
      then(resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) {
        return new Promise<Result>((done, fail) => {
          void answer.then(done, fail)
          signal?.addEventListener('abort', () => fail(new DOMException('The operation was aborted.', 'AbortError')))
        }).then(resolve, reject)
      },
    }
    return builder
  }
  return {
    supabase: {
      auth: {
        getSession: () => {
          mocks.sessionCalls++
          return mocks.getSession()
        },
      },
      from: (table: string) => ({
        upsert: (payload: unknown, opts: unknown) => run({ table, op: 'upsert', payload, opts }),
        update: (payload: unknown) => ({
          eq: (col: string, val: string) => run({ table, op: 'update', payload, col, val }),
        }),
        // delete().eq(...) is a delete by id; a second eq() makes it a delete by filters (delete_where).
        delete: () => {
          const filters: Record<string, string> = {}
          const chain = {
            eq(col: string, val: string) {
              filters[col] = val
              return chain
            },
            abortSignal(signal: AbortSignal) {
              const cols = Object.keys(filters)
              const call =
                cols.length === 1
                  ? { table, op: 'delete', col: cols[0], val: filters[cols[0]] }
                  : { table, op: 'delete_where', filters: { ...filters } }
              return run(call).abortSignal(signal)
            },
          }
          return chain
        },
      }),
    },
  }
})

import * as engine from '../lib/syncEngine'

const calls = () => mocks.calls as Call[]
const OK: Result = { error: null, status: 200 }
const NETWORK: Result = { error: { message: 'TypeError: Failed to fetch' }, status: 0 }

const insert = (table: string, id: string, payload: Record<string, unknown> = {}, user = 'u1') => ({
  user_id: user,
  table,
  op: 'insert' as const,
  row_id: id,
  payload: { id, user_id: user, ...payload },
})
const update = (table: string, id: string, payload: Record<string, unknown>, user = 'u1') => ({
  user_id: user,
  table,
  op: 'update' as const,
  row_id: id,
  payload,
})
const delWhere = (table: string, parentType: string, parentId: string, user = 'u1') => ({
  user_id: user,
  table,
  op: 'delete_where' as const,
  row_id: `${parentType}:${parentId}`,
  payload: { parent_type: parentType, parent_id: parentId },
})
const del = (table: string, id: string, user = 'u1') => ({
  user_id: user,
  table,
  op: 'delete' as const,
  row_id: id,
  payload: {},
})

// Kept before any test installs fake timers.
const realSetTimeout = setTimeout

// Listeners added by a test are removed after it.
const offs: Array<() => void> = []
const onSynced = (table: string, cb: (userId: string) => void) => void offs.push(engine.onTableSynced(table, cb))
const onFailed = (cb: (failure: engine.SyncFailure) => void) => void offs.push(engine.onFailed(cb))

const sessionFor = (id: string) => ({ data: { session: { user: { id } } } })
/** Makes getSession wait until the returned function is called. */
function holdSession() {
  let open!: () => void
  const gate = new Promise<void>(resolve => (open = resolve))
  mocks.getSession = async () => {
    await gate
    return sessionFor('u1')
  }
  return open
}
/** Makes the server wait for the returned function, then answer OK. */
function holdServer() {
  let open!: () => void
  const gate = new Promise<Result>(resolve => (open = () => resolve(OK)))
  mocks.respond = () => gate
  return open
}

/** Waits (with real macrotask ticks, so fake timers do not matter) until `condition` holds. */
async function until(condition: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return
    await new Promise<void>(resolve => realSetTimeout(resolve, 0))
  }
  throw new Error('condition not met')
}
const idle = () => until(() => !engine.getStatus().syncing)
const outbox = () => localDb.outboxList('u1')
const shape = async () => (await outbox()).map(e => `${e.op}:${e.table}:${e.row_id}`)

describe('syncEngine', () => {
  beforeEach(async () => {
    engine.stopSync()
    mocks.calls = []
    mocks.sessionCalls = 0
    mocks.respond = () => OK
    mocks.getSession = () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await localDb.clearOutbox()
    await localDb.clearAll()
    queryCache.clear()
  })

  afterEach(() => {
    for (const off of offs.splice(0)) off()
    engine.stopSync()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('compaction', () => {
    it('merges an update into a pending insert', async () => {
      await engine.enqueue(insert('todos', 'a', { title: 'x', position: 1 }))
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      const [entry] = await outbox()
      expect(await shape()).toEqual(['insert:todos:a'])
      expect(entry.payload).toEqual({ id: 'a', user_id: 'u1', title: 'y', position: 1 })
    })

    it('merges consecutive updates for the same row but not for other rows', async () => {
      await engine.enqueue(update('todos', 'a', { title: 'one' }))
      await engine.enqueue(update('todos', 'b', { title: 'other' }))
      await engine.enqueue(update('todos', 'a', { position: 5 }))
      expect(await shape()).toEqual(['update:todos:a', 'update:todos:b'])
      expect((await outbox())[0].payload).toEqual({ title: 'one', position: 5 })
    })

    it('does not merge across an insert that a later edit could reference', async () => {
      await engine.enqueue(insert('events', 'e1', { calendar_id: 'c1' }))
      await engine.enqueue(insert('calendars', 'c2'))
      await engine.enqueue(update('events', 'e1', { calendar_id: 'c2' }))
      expect(await shape()).toEqual(['insert:events:e1', 'insert:calendars:c2', 'update:events:e1'])
    })

    it('a delete for a row whose insert is pending removes every entry for that row', async () => {
      await engine.enqueue(insert('todos', 'a'))
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      await engine.enqueue(insert('todos', 'b'))
      await engine.enqueue(del('todos', 'a'))
      expect(await shape()).toEqual(['insert:todos:b'])
    })

    it('a delete after a pending upsert keeps the delete: the upsert may have updated a row the server has', async () => {
      await engine.enqueue({ ...insert('recurrence_exceptions', 'a'), op: 'upsert', on_conflict: 'parent_id' })
      await engine.enqueue(del('recurrence_exceptions', 'a'))
      expect(await shape()).toEqual(['delete:recurrence_exceptions:a'])
    })

    it('a delete after pending updates drops the updates and keeps the delete', async () => {
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      await engine.enqueue(update('events', 'a', { title: 'same id, other table' }))
      await engine.enqueue(del('todos', 'a'))
      expect(await shape()).toEqual(['update:events:a', 'delete:todos:a'])
    })

    it('never changes an entry that is being sent: appends instead', async () => {
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      const [entry] = await outbox()
      await localDb.outboxUpdate(entry.seq, { sending_at: Date.now() })
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      expect(await shape()).toEqual(['insert:todos:a', 'update:todos:a'])
      expect((await outbox())[0].payload.title).toBe('x')
      // A delete cannot cancel a sent insert either: the update goes, the delete is appended.
      await engine.enqueue(del('todos', 'a'))
      expect(await shape()).toEqual(['insert:todos:a', 'delete:todos:a'])
    })

    it('never merges a delete_where into other entries and keeps it behind earlier writes', async () => {
      await engine.enqueue({
        ...insert('recurrence_exceptions', 'x1', { parent_type: 'todo', parent_id: 'p1' }),
        op: 'upsert',
      })
      await engine.enqueue(delWhere('recurrence_exceptions', 'todo', 'p1'))
      await engine.enqueue(delWhere('recurrence_exceptions', 'todo', 'p1'))
      await engine.enqueue(update('recurrence_exceptions', 'x1', { exception_type: 'edited' }))
      // The update may merge back into the upsert (same row), but the delete_where entries stay as they are.
      expect((await shape()).filter(s => s.startsWith('delete_where'))).toEqual([
        'delete_where:recurrence_exceptions:todo:p1',
        'delete_where:recurrence_exceptions:todo:p1',
      ])
      expect((await shape())[0]).toBe('upsert:recurrence_exceptions:x1')
    })

    it('a delete of a row does not touch a delete_where entry', async () => {
      await engine.enqueue(delWhere('recurrence_exceptions', 'todo', 'p1'))
      await engine.enqueue(del('recurrence_exceptions', 'x1'))
      expect(await shape()).toEqual(['delete_where:recurrence_exceptions:todo:p1', 'delete:recurrence_exceptions:x1'])
    })

    it('treats a stale sending mark as a crashed sender', async () => {
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      const [entry] = await outbox()
      await localDb.outboxUpdate(entry.seq, { sending_at: Date.now() - 10 * 60_000 })
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      expect(await shape()).toEqual(['insert:todos:a'])
    })
  })

  describe('changing the queue after local removals', () => {
    it('cancelQueued drops inserts, upserts and updates for the ids, but not deletes, other rows or entries being sent', async () => {
      await engine.enqueue(insert('focus_sessions', 'a'))
      await engine.enqueue(update('focus_sessions', 'a', { start_time: 't' })) // merged into the insert
      await engine.enqueue(insert('focus_sessions', 'b'))
      await engine.enqueue(insert('focus_sessions', 'c'))
      await engine.enqueue(insert('todos', 'a'))
      await engine.enqueue(insert('focus_sessions', 'd'))
      const sent = (await outbox()).filter(e => e.row_id === 'b' || e.row_id === 'd')
      for (const e of sent) await localDb.outboxUpdate(e.seq, { sending_at: Date.now() })
      await engine.enqueue(del('focus_sessions', 'd')) // appended after the sent insert
      await engine.cancelQueued('u1', 'focus_sessions', ['a', 'b', 'd'])
      expect(await shape()).toEqual([
        'insert:focus_sessions:b',
        'insert:focus_sessions:c',
        'insert:todos:a',
        'insert:focus_sessions:d',
        'delete:focus_sessions:d',
      ])
    })

    it('cancelQueued also drops writes that point at a removed parent, even for rows it was not told about', async () => {
      await engine.enqueue(insert('focus_sessions', 's1', { subject_id: 'subj' }))
      await engine.enqueue(insert('focus_sessions', 's2', { subject_id: 'other' }))
      await engine.cancelQueued('u1', 'focus_sessions', [], { column: 'subject_id', value: 'subj' })
      expect(await shape()).toEqual(['insert:focus_sessions:s2'])
    })

    it('nullQueuedReference sets the column to null in queued writes that name the value', async () => {
      await engine.enqueue(insert('focus_sessions', 's1', { subsection_id: 'sub1', start_time: 't' }))
      await engine.enqueue(update('focus_sessions', 's9', { subsection_id: 'sub1' }))
      await engine.enqueue(insert('focus_sessions', 's2', { subsection_id: 'sub2' }))
      await engine.nullQueuedReference('u1', 'focus_sessions', 'subsection_id', 'sub1')
      expect((await outbox()).map(e => e.payload.subsection_id)).toEqual([null, null, 'sub2'])
      expect((await outbox())[0].payload.start_time).toBe('t')
    })

    it('nullQueuedReference leaves an entry that is being sent alone', async () => {
      await engine.enqueue(insert('focus_sessions', 's1', { subsection_id: 'sub1' }))
      const [entry] = await outbox()
      await localDb.outboxUpdate(entry.seq, { sending_at: Date.now() })
      await engine.nullQueuedReference('u1', 'focus_sessions', 'subsection_id', 'sub1')
      expect((await outbox())[0].payload.subsection_id).toBe('sub1')
    })
  })

  describe('sending', () => {
    it('sends a delete_where as a delete filtered by parent, after the writes queued before it', async () => {
      await engine.enqueue({
        ...insert('recurrence_exceptions', 'x1', { parent_type: 'todo', parent_id: 'p1' }),
        op: 'upsert',
      })
      await engine.enqueue(delWhere('recurrence_exceptions', 'todo', 'p1'))
      engine.startSync('u1')
      await until(() => calls().length === 2)
      await idle()
      expect(calls().map(c => c.op)).toEqual(['upsert', 'delete_where'])
      expect(calls()[1]).toEqual({
        table: 'recurrence_exceptions',
        op: 'delete_where',
        filters: { parent_type: 'todo', parent_id: 'p1' },
      })
      expect(await outbox()).toEqual([])
    })

    it('refuses to send a delete_where without both filters (it would delete everything)', async () => {
      const failed = vi.fn()
      onFailed(failed)
      await engine.enqueue({ ...delWhere('recurrence_exceptions', 'todo', 'p1'), payload: { parent_type: 'todo' } })
      engine.startSync('u1')
      await idle()
      await until(() => failed.mock.calls.length === 1)
      expect(calls()).toEqual([])
      expect(await outbox()).toEqual([])
    })

    it('keeps a delete_where on a network failure and resumes it on the next start', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = () => NETWORK
      await engine.enqueue(delWhere('recurrence_exceptions', 'todo', 'p1'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      const [entry] = await outbox()
      expect(entry).toMatchObject({ op: 'delete_where', attempts: 0 })
      expect(entry.claim).toBeUndefined()

      engine.stopSync()
      mocks.respond = () => OK
      engine.startSync('u1')
      await until(() => calls().length === 2)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it('drops a refused delete_where and emits failed, then goes on', async () => {
      mocks.respond = call =>
        (call as Call).op === 'delete_where' ? { error: { message: 'rls', code: '42501' }, status: 403 } : OK
      const failed = vi.fn()
      onFailed(failed)
      await engine.enqueue(delWhere('recurrence_exceptions', 'todo', 'p1'))
      await engine.enqueue(insert('todos', 't1'))
      engine.startSync('u1')
      await until(() => calls().length === 2)
      await idle()
      expect(failed).toHaveBeenCalledWith({ table: 'recurrence_exceptions', rowId: 'todo:p1', message: 'rls' })
      expect(await outbox()).toEqual([])
    })

    it('sends strictly in order: calendar before the event inside it', async () => {
      await engine.enqueue(insert('calendars', 'c1', { name: 'Cal' }))
      await engine.enqueue(insert('events', 'e1', { calendar_id: 'c1' }))
      await engine.enqueue(update('events', 'e0', { title: 'late' }))
      engine.startSync('u1')
      await until(() => calls().length === 3)
      expect(calls().map(c => `${c.op}:${c.table}`)).toEqual(['upsert:calendars', 'upsert:events', 'update:events'])
      await idle()
      expect(await outbox()).toEqual([])
      expect(engine.getStatus().pending).toBe(0)
    })

    it('sends inserts as upserts on id, updates without single, deletes by id', async () => {
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      await engine.enqueue(update('todos', 'b', { title: 'y' }))
      await engine.enqueue(del('todos', 'c'))
      await engine.enqueue({
        ...insert('recurrence_exceptions', 'r'),
        op: 'upsert',
        on_conflict: 'parent_id,exception_date',
      })
      engine.startSync('u1')
      await until(() => calls().length === 4)
      expect(calls()).toEqual([
        { table: 'todos', op: 'upsert', payload: { id: 'a', user_id: 'u1', title: 'x' }, opts: { onConflict: 'id' } },
        { table: 'todos', op: 'update', payload: { title: 'y' }, col: 'id', val: 'b' },
        { table: 'todos', op: 'delete', col: 'id', val: 'c' },
        {
          table: 'recurrence_exceptions',
          op: 'upsert',
          payload: { id: 'r', user_id: 'u1' },
          opts: { onConflict: 'parent_id,exception_date' },
        },
      ])
    })

    it('a retry after a lost response is idempotent', async () => {
      // The server stores the row but the response never arrives, so the entry stays queued.
      const server = new Map<string, unknown>()
      let lostFirst = true
      mocks.respond = call => {
        const c = call as Call
        server.set(c.payload!.id as string, c.payload)
        if (lostFirst) {
          lostFirst = false
          return NETWORK
        }
        return OK
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      expect(await shape()).toEqual(['insert:todos:a'])

      await vi.advanceTimersByTimeAsync(1000)
      await until(() => calls().length === 2)
      await idle()
      expect(calls()[1]).toEqual(calls()[0])
      expect(server.size).toBe(1)
      expect(await outbox()).toEqual([])
    })

    it('keeps the entry on a network failure and backs off 1s, 2s, 4s ... capped at 60s', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = () => NETWORK
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)

      const [entry] = await outbox()
      // A lost connection is never counted against the entry.
      expect(entry.attempts).toBe(0)
      expect(entry.last_error).toMatch(/fetch/i)
      expect(engine.getStatus().lastError).toMatch(/fetch/i)

      await vi.advanceTimersByTimeAsync(999)
      expect(calls().length).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      await until(() => calls().length === 2 && !engine.getStatus().syncing)

      await vi.advanceTimersByTimeAsync(1999)
      expect(calls().length).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      await until(() => calls().length === 3 && !engine.getStatus().syncing)

      // Keep failing until the delay hits the cap, then it stays at 60s.
      for (const delay of [4000, 8000, 16000, 32000, 60000, 60000]) {
        const before = calls().length
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(calls().length).toBe(before)
        await vi.advanceTimersByTimeAsync(1)
        await until(() => calls().length === before + 1 && !engine.getStatus().syncing)
      }
      expect((await outbox())[0].attempts).toBe(0)

      mocks.respond = () => OK
      await vi.advanceTimersByTimeAsync(60_000)
      await until(() => calls().length === 10)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it('retries right away when the browser comes back online', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = () => NETWORK
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)

      mocks.respond = () => OK
      window.dispatchEvent(new Event('online'))
      await until(() => calls().length === 2)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it('retries when the tab becomes visible and on the next enqueue', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = () => NETWORK
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)

      document.dispatchEvent(new Event('visibilitychange'))
      await until(() => calls().length === 2 && !engine.getStatus().syncing)

      mocks.respond = () => OK
      await engine.enqueue(insert('todos', 'b'))
      await until(() => calls().length === 4)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it.each([408, 429, 500, 503])('treats HTTP %i as a network failure', async status => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = () => ({ error: { message: 'busy' }, status })
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      expect(await shape()).toEqual(['insert:todos:a'])
    })

    it('refreshes the session once on an auth failure, then succeeds', async () => {
      let first = true
      mocks.respond = () => {
        if (!first) return OK
        first = false
        return { error: { message: 'JWT expired', code: 'PGRST301' }, status: 401 }
      }
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 2)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it('holds the queue when the auth failure persists', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = () => ({ error: { message: 'JWT expired' }, status: 401 })
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 2 && !engine.getStatus().syncing)
      expect(await shape()).toEqual(['insert:todos:a'])
      expect(engine.getStatus().lastError).toMatch(/jwt/i)
    })

    it('drops a refused write and the later writes for the same row, emits failed, and goes on', async () => {
      mocks.respond = call => {
        const c = call as Call
        if (c.table === 'events' && c.op === 'upsert') {
          return { error: { message: 'violates foreign key constraint', code: '23503' }, status: 409 }
        }
        return OK
      }
      const failed = vi.fn()
      onFailed(failed)
      queryCache.set('events:start_time:asc', [])
      queryCache.set('todos:created_at:asc', [])

      await engine.enqueue(insert('events', 'e1'))
      await engine.enqueue(insert('todos', 't1'))
      await engine.enqueue(update('events', 'e1', { title: 'x' })) // merges into the insert
      await engine.enqueue(update('todos', 't1', { title: 'y' }))
      engine.startSync('u1')
      await until(() => calls().length === 2)
      await idle()

      expect(failed).toHaveBeenCalledTimes(1)
      expect(failed).toHaveBeenCalledWith({ table: 'events', rowId: 'e1', message: 'violates foreign key constraint' })
      expect(calls().map(c => `${c.op}:${c.table}`)).toEqual(['upsert:events', 'upsert:todos'])
      expect(await outbox()).toEqual([])
      // The failed table's cached list is dropped; other tables keep theirs.
      expect(queryCache.has('events:start_time:asc')).toBe(false)
      expect(queryCache.has('todos:created_at:asc')).toBe(true)
    })

    it('removes later entries of the same row when an earlier one is refused', async () => {
      // Update after a sent insert is appended (not merged), so it must be dropped with the failed insert.
      mocks.respond = call => ((call as Call).op === 'upsert' ? { error: { message: 'rls' }, status: 403 } : OK)
      await engine.enqueue(insert('todos', 'a'))
      const [entry] = await outbox()
      await localDb.outboxUpdate(entry.seq, { sending_at: Date.now() })
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      await engine.enqueue(update('todos', 'b', { title: 'other' }))
      engine.startSync('u1')
      await until(() => calls().length === 2)
      await idle()
      expect(calls().map(c => `${c.op}:${c.val ?? c.payload?.id}`)).toEqual(['upsert:a', 'update:b'])
      expect(await outbox()).toEqual([])
    })

    it('holds the queue while there is no session for the user, never sending as anon', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.getSession = () => Promise.resolve({ data: { session: null } })
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => mocks.sessionCalls >= 1 && !engine.getStatus().syncing)
      expect(calls()).toEqual([])
      expect(engine.getStatus().pending).toBe(1)

      // A session for somebody else does not count either.
      mocks.getSession = () => Promise.resolve({ data: { session: { user: { id: 'other' } } } })
      await vi.advanceTimersByTimeAsync(1000)
      await until(() => mocks.sessionCalls >= 2 && !engine.getStatus().syncing)
      expect(calls()).toEqual([])

      mocks.getSession = () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } })
      window.dispatchEvent(new Event('online'))
      await until(() => calls().length === 1)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it('never sends another user entries', async () => {
      await engine.enqueue(insert('todos', 'theirs', {}, 'u2'))
      await engine.enqueue(insert('todos', 'mine'))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await idle()
      expect(calls().map(c => c.payload?.id)).toEqual(['mine'])
      expect((await localDb.outboxList('u2')).length).toBe(1)
    })

    it('resumes entries left in the outbox by an earlier session', async () => {
      await localDb.outboxApply('u1', () => ({
        add: { ...insert('todos', 'old'), created_at: '2026-01-01T00:00:00Z', attempts: 3, last_error: 'offline' },
      }))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await idle()
      expect(calls()[0].payload?.id).toBe('old')
      expect(await outbox()).toEqual([])
    })

    it('stops sending after stopSync and keeps the queued writes', async () => {
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      engine.stopSync()
      await new Promise<void>(resolve => realSetTimeout(resolve, 50))
      expect(calls()).toEqual([])
      await engine.enqueue(insert('todos', 'b'))
      await new Promise<void>(resolve => realSetTimeout(resolve, 50))
      expect(calls()).toEqual([])
      expect(await shape()).toEqual(['insert:todos:a', 'insert:todos:b'])
      // Nothing is left marked as being sent.
      expect((await outbox()).map(e => e.claim)).toEqual([undefined, undefined])
    })

    it('survives a start, stop, start replay and a repeated start without sending twice', async () => {
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      engine.stopSync()
      engine.startSync('u1')
      engine.startSync('u1')
      await until(() => calls().length >= 1)
      await idle()
      expect(calls().map(c => c.payload?.id)).toEqual(['a'])
      expect(await outbox()).toEqual([])
    })

    it('uses a Web Lock named muffin-sync when available, and works without one', async () => {
      const request = vi.fn((_name: string, callback: () => Promise<void>) => callback())
      vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request } }))
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await idle()
      expect(request).toHaveBeenCalledWith('muffin-sync', expect.any(Function))
      expect(await outbox()).toEqual([])

      // jsdom has no navigator.locks: the in-tab mutex alone must work.
      vi.unstubAllGlobals()
      expect((navigator as { locks?: unknown }).locks).toBeUndefined()
      await engine.enqueue(insert('todos', 'b'))
      await until(() => calls().length === 2)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it('runs one pass at a time inside the tab', async () => {
      let active = 0
      let maxActive = 0
      mocks.respond = async () => {
        maxActive = Math.max(maxActive, ++active)
        await new Promise<void>(resolve => realSetTimeout(resolve, 0))
        active--
        return OK
      }
      for (const id of ['a', 'b', 'c']) await engine.enqueue(insert('todos', id))
      engine.startSync('u1')
      void engine.flushNow()
      void engine.flushNow()
      await until(() => calls().length === 3)
      await idle()
      expect(maxActive).toBe(1)
    })
  })

  describe('claiming and edits made while sending', () => {
    it('sends an update made while the session check is pending (nothing is lost)', async () => {
      const open = holdSession()
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      engine.startSync('u1')
      await until(() => mocks.sessionCalls >= 1)
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      open()
      await until(() => calls().length >= 1)
      await idle()
      expect(calls().map(c => `${c.op}:${c.payload?.title}`)).toEqual(['upsert:y'])
      expect(await outbox()).toEqual([])
    })

    it('a delete made while the session check is pending cancels the insert: the row does not come back', async () => {
      const open = holdSession()
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      engine.startSync('u1')
      await until(() => mocks.sessionCalls >= 1)
      await engine.enqueue(del('todos', 'a'))
      open()
      await idle()
      expect(calls()).toEqual([])
      expect(await outbox()).toEqual([])
    })

    it('an edit made while the insert is in flight is sent after it, not lost', async () => {
      const open = holdServer()
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      expect(await shape()).toEqual(['insert:todos:a', 'update:todos:a'])
      expect((await outbox())[0].payload.title).toBe('x')
      mocks.respond = () => OK
      open()
      await until(() => calls().length === 2)
      await idle()
      expect(calls().map(c => `${c.op}:${c.payload?.title}`)).toEqual(['upsert:x', 'update:y'])
      expect(await outbox()).toEqual([])
    })

    it('a delete made while the insert is in flight is sent after it', async () => {
      const open = holdServer()
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await engine.enqueue(del('todos', 'a'))
      mocks.respond = () => OK
      open()
      await until(() => calls().length === 2)
      await idle()
      expect(calls().map(c => `${c.op}:${c.table}`)).toEqual(['upsert:todos', 'delete:todos'])
      expect(await outbox()).toEqual([])
    })

    it('two quick edits during a send merge into one follow-up write', async () => {
      const open = holdServer()
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      await engine.enqueue(update('todos', 'a', { position: 2 }))
      expect(await shape()).toEqual(['insert:todos:a', 'update:todos:a'])
      mocks.respond = () => OK
      open()
      await until(() => calls().length === 2)
      await idle()
      expect(calls()[1]).toMatchObject({ op: 'update', payload: { title: 'y', position: 2 } })
      expect(calls().length).toBe(2)
      expect(await outbox()).toEqual([])
    })

    it('keeps a merged entry when the send it was merged under finishes (claim expired)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const open = holdServer()
      await engine.enqueue(insert('todos', 'a', { title: 'x' }))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      // The send is taken for dead after the TTL, so the edit merges into the entry.
      vi.setSystemTime(Date.now() + 10 * 60_000)
      await engine.enqueue(update('todos', 'a', { title: 'y' }))
      expect(await shape()).toEqual(['insert:todos:a'])
      mocks.respond = () => OK
      open()
      await until(() => calls().length === 2)
      await idle()
      // The old send finishing must not delete the merged entry: it is sent again.
      expect(calls().map(c => c.payload?.title)).toEqual(['x', 'y'])
      expect(await outbox()).toEqual([])
    })
  })

  describe('request timeout and attempts cap', () => {
    it('aborts a request that stalls for 30s and retries it as a lost connection', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = () => new Promise<Result>(() => {})
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(engine.getStatus().syncing).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      await until(() => !engine.getStatus().syncing)

      const [entry] = await outbox()
      expect(entry).toMatchObject({ row_id: 'a', attempts: 0, last_error: 'Request timed out' })
      expect(entry.claim).toBeUndefined()

      mocks.respond = () => OK
      await vi.advanceTimersByTimeAsync(1000)
      await until(() => calls().length === 2)
      await idle()
      expect(await outbox()).toEqual([])
    })

    it('drops an entry the server keeps failing with 5xx after 8 tries, and goes on', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = call => ((call as Call).table === 'events' ? { error: { message: 'boom' }, status: 503 } : OK)
      const failed = vi.fn()
      onFailed(failed)
      await engine.enqueue(insert('events', 'e1'))
      await engine.enqueue(insert('todos', 't1'))
      engine.startSync('u1')

      const delays = [1000, 2000, 4000, 8000, 16000, 32000, 60000]
      for (let i = 1; i <= 7; i++) {
        await until(() => calls().length === i && !engine.getStatus().syncing)
        expect((await outbox())[0]).toMatchObject({ row_id: 'e1', attempts: i })
        expect(failed).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(delays[i - 1])
      }
      await until(() => calls().length === 9 && !engine.getStatus().syncing)
      expect(calls().map(c => `${c.op}:${c.table}`)).toEqual([...Array(8).fill('upsert:events'), 'upsert:todos'])
      expect(failed).toHaveBeenCalledTimes(1)
      expect(failed).toHaveBeenCalledWith({ table: 'events', rowId: 'e1', message: 'boom' })
      expect(await outbox()).toEqual([])
    })

    it('does not count lost connections or an offline browser toward the cap', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      const failed = vi.fn()
      onFailed(failed)
      mocks.respond = () => ({ error: { message: 'bad gateway' }, status: 502 })
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      for (let i = 1; i <= 10; i++) {
        await until(() => calls().length === i && !engine.getStatus().syncing)
        await vi.advanceTimersByTimeAsync(60_000)
      }
      expect(failed).not.toHaveBeenCalled()
      expect((await outbox())[0]).toMatchObject({ row_id: 'a', attempts: 0 })
    })
  })

  describe('stuck status', () => {
    const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    it('lost connections are not stuck right away, but become stuck after 60s while the browser is online', async () => {
      fakeClock()
      mocks.respond = () => NETWORK
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      expect(engine.getStatus()).toMatchObject({ lastError: expect.stringMatching(/fetch/i), stuck: false })

      await vi.advanceTimersByTimeAsync(30_000)
      expect(engine.getStatus().stuck).toBe(false)
      await vi.advanceTimersByTimeAsync(31_000)
      expect(engine.getStatus().stuck).toBe(true)

      // Sending works again: nothing is stuck any more.
      mocks.respond = () => OK
      await vi.advanceTimersByTimeAsync(60_000)
      await until(() => !engine.getStatus().syncing && engine.getStatus().pending === 0)
      expect(engine.getStatus()).toMatchObject({ stuck: false, lastError: null })
    })

    it('an offline browser is never stuck, however long it lasts', async () => {
      fakeClock()
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      mocks.respond = () => NETWORK
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(engine.getStatus().stuck).toBe(false)
    })

    it('coming back online starts a fresh count', async () => {
      fakeClock()
      mocks.respond = () => NETWORK
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      await vi.advanceTimersByTimeAsync(50_000)
      window.dispatchEvent(new Event('online'))
      await until(() => !engine.getStatus().syncing)
      await vi.advanceTimersByTimeAsync(20_000)
      // 70s since the first failure, but only 20s since the connection came back.
      expect(engine.getStatus().stuck).toBe(false)
    })

    it('is stuck once the same entry got 3 server-answered failures', async () => {
      fakeClock()
      mocks.respond = () => ({ error: { message: 'boom' }, status: 503 })
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      expect(engine.getStatus().stuck).toBe(false)
      await vi.advanceTimersByTimeAsync(1000)
      await until(() => calls().length === 2 && !engine.getStatus().syncing)
      expect(engine.getStatus().stuck).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      await until(() => calls().length === 3 && !engine.getStatus().syncing)
      expect(engine.getStatus().stuck).toBe(true)
    })

    it('waiting for a session is flagged as such and is not stuck, even after minutes', async () => {
      fakeClock()
      mocks.getSession = () => Promise.resolve({ data: { session: null } })
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => mocks.sessionCalls >= 1 && !engine.getStatus().syncing)
      expect(engine.getStatus()).toMatchObject({
        waitingForSignIn: true,
        stuck: false,
        lastError: 'Waiting for sign-in',
      })
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(engine.getStatus()).toMatchObject({ waitingForSignIn: true, stuck: false })

      mocks.getSession = () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } })
      window.dispatchEvent(new Event('online'))
      await until(() => calls().length === 1)
      await until(() => !engine.getStatus().syncing)
      expect(engine.getStatus()).toMatchObject({ waitingForSignIn: false, stuck: false, lastError: null })
    })

    it('a permanently refused write is dropped and does not leave the queue stuck', async () => {
      fakeClock()
      mocks.respond = call => {
        const c = call as Call
        if (c.table === 'events') return { error: { message: 'rls' }, status: 403 }
        return { error: { message: 'boom' }, status: 503 }
      }
      await engine.enqueue(insert('events', 'e1'))
      engine.startSync('u1')
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      expect(await outbox()).toEqual([])
      expect(engine.getStatus()).toMatchObject({ stuck: false, lastError: null, pending: 0 })
    })

    it('stopSync clears stuck', async () => {
      fakeClock()
      mocks.respond = () => ({ error: { message: 'boom' }, status: 503 })
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await vi.advanceTimersByTimeAsync(0)
      await until(() => calls().length === 1 && !engine.getStatus().syncing)
      await vi.advanceTimersByTimeAsync(61_000)
      await until(() => engine.getStatus().stuck)
      engine.stopSync()
      expect(engine.getStatus().stuck).toBe(false)
    })
  })

  describe('events and status', () => {
    it('reports the table as synced once its writes are all sent', async () => {
      const synced = vi.fn()
      onSynced('todos', synced)
      const other = vi.fn()
      onSynced('events', other)
      await engine.enqueue(insert('todos', 'a'))
      await engine.enqueue(insert('todos', 'b'))
      engine.startSync('u1')
      await until(() => synced.mock.calls.length > 0)
      await idle()
      expect(calls().length).toBe(2)
      expect(synced).toHaveBeenCalledTimes(1)
      expect(synced).toHaveBeenCalledWith('u1')
      expect(other).not.toHaveBeenCalled()
    })

    it('does not report synced while the table still has queued writes', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      mocks.respond = call => ((call as Call).table === 'events' ? NETWORK : OK)
      const todosSynced = vi.fn()
      const eventsSynced = vi.fn()
      onSynced('todos', todosSynced)
      onSynced('events', eventsSynced)
      await engine.enqueue(insert('todos', 'a'))
      await engine.enqueue(insert('events', 'e'))
      engine.startSync('u1')
      await until(() => calls().length === 2 && !engine.getStatus().syncing)
      // Todos are drained and reported; events are still queued and must not be.
      expect(todosSynced).toHaveBeenCalledTimes(1)
      expect(eventsSynced).not.toHaveBeenCalled()
      mocks.respond = () => OK
      await vi.advanceTimersByTimeAsync(1000)
      await until(() => eventsSynced.mock.calls.length > 0)
      await idle()
      expect(eventsSynced).toHaveBeenCalledTimes(1)
      expect(todosSynced).toHaveBeenCalledTimes(1)
    })

    it('notifies status subscribers with pending and syncing', async () => {
      const seen: string[] = []
      engine.subscribe(() => seen.push(`${engine.getStatus().pending}/${engine.getStatus().syncing}`))
      await engine.enqueue(insert('todos', 'a'))
      engine.startSync('u1')
      await until(() => calls().length === 1)
      await idle()
      expect(seen).toContain('1/true')
      expect(engine.getStatus()).toEqual({
        pending: 0,
        syncing: false,
        lastError: null,
        stuck: false,
        waitingForSignIn: false,
      })
    })

    it('rejects enqueue when the local database is unavailable', async () => {
      await localDb.closeDb()
      vi.stubGlobal('indexedDB', undefined)
      await expect(engine.enqueue(insert('todos', 'a'))).rejects.toThrow(/device/)
      // No database means no outbox, so fetches keep working from the network.
      expect(await engine.hasPending('u1', 'todos')).toBe(false)
      await localDb.closeDb()
    })
  })
})
