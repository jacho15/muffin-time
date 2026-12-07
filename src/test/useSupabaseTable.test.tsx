import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as localDb from '../lib/localDb'
import * as syncEngine from '../lib/syncEngine'
import { clearTableCache } from '../lib/tableCache'

type Todo = { id: string; user_id: string; title: string; position: number | null }

const mocks = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  isGuest: false,
  pushToast: vi.fn(),
  // What the next select().eq().order().limit() resolves with.
  selectResult: () => Promise.resolve({ data: [] as unknown[], error: null as unknown }),
  // The sync engine's writes: every call is recorded here and answered with `writeResult`.
  writes: [] as unknown[],
  writeResult: () => Promise.resolve({ error: null as unknown, status: 200 }),
  // What supabase.auth.getSession() resolves with; the default is a valid session for u1.
  getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } as unknown } }),
}))

// Writes resolve like a supabase-js builder: awaitable, with a no-op abortSignal().
const answerWrite = () => {
  const answer = mocks.writeResult()
  return Object.assign(answer, { abortSignal: () => answer })
}

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => mocks.getSession() },
    from: (table: string) => ({
      select: () => ({ eq: () => ({ order: () => ({ limit: () => mocks.selectResult() }) }) }),
      upsert: (payload: unknown) => {
        mocks.writes.push({ table, op: 'upsert', payload })
        return answerWrite()
      },
      update: (payload: unknown) => ({
        eq: (_col: string, id: string) => {
          mocks.writes.push({ table, op: 'update', id, payload })
          return answerWrite()
        },
      }),
      delete: () => ({
        eq: (_col: string, id: string) => {
          mocks.writes.push({ table, op: 'delete', id })
          return answerWrite()
        },
      }),
    }),
  },
}))
vi.mock('../hooks/useAuth', () => {
  // A stable object, like the real context: a new one per render would loop refetch.
  const value = {
    get user() {
      return mocks.user
    },
    get isGuest() {
      return mocks.isGuest
    },
  }
  return { useAuth: () => value }
})
vi.mock('../hooks/useToast', () => {
  const value = { pushToast: mocks.pushToast }
  return { useToast: () => value }
})

import { useSupabaseTable } from '../hooks/useSupabaseTable'

const todo = (id: string, position: number | null): Todo => ({ id, user_id: 'u1', title: id, position })

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
}

const renderTable = () => renderHook(() => useSupabaseTable<Todo>('todos', 'position', true))

describe('useSupabaseTable with a local database', () => {
  beforeEach(async () => {
    mocks.user = { id: 'u1' }
    mocks.isGuest = false
    mocks.pushToast.mockReset()
    mocks.selectResult = () => Promise.resolve({ data: [], error: null })
    mocks.getSession = () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } })
    mocks.writes = []
    mocks.writeResult = () => Promise.resolve({ error: null, status: 200 })
    syncEngine.stopSync()
    clearTableCache()
    await localDb.clearOutbox()
    await localDb.clearAll()
    setOnline(true)
  })

  afterEach(() => {
    syncEngine.stopSync()
    vi.restoreAllMocks()
  })

  it('renders local rows, sorted with nulls last, before the network resolves', async () => {
    await localDb.putMany('todos', [todo('c', null), todo('b', 2), todo('a', 1)])
    let release!: (value: { data: Todo[]; error: null }) => void
    mocks.selectResult = () => new Promise(resolve => (release = resolve))

    const { result } = renderTable()

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.rows.map(r => r.id)).toEqual(['a', 'b', 'c'])

    // The network answer then replaces the local rows, in state and in the local database.
    await act(async () => release({ data: [todo('z', 1)], error: null }))
    await waitFor(() => expect(result.current.rows.map(r => r.id)).toEqual(['z']))
    await waitFor(async () => expect((await localDb.getAll<Todo>('todos', 'u1')).map(r => r.id)).toEqual(['z']))
  })

  it('orders descending with nulls first, like PostgREST', async () => {
    await localDb.putMany('todos', [todo('c', null), todo('b', 2), todo('a', 1)])
    setOnline(false)
    const { result } = renderHook(() => useSupabaseTable<Todo>('todos', 'position', false))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.rows.map(r => r.id)).toEqual(['c', 'b', 'a'])
  })

  it('keeps local rows when the session is missing and the anon request returns an empty list', async () => {
    await localDb.put('todos', todo('a', 1))
    mocks.getSession = () => Promise.resolve({ data: { session: null } })
    const select = vi.fn(() => Promise.resolve({ data: [], error: null }))
    mocks.selectResult = select

    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))
    // The online refetch (fallback mode, user set but no session) must not wipe either.
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })

    expect(select).not.toHaveBeenCalled()
    expect(result.current.rows.map(r => r.id)).toEqual(['a'])
    expect((await localDb.getAll('todos', 'u1')).length).toBe(1)
    expect(mocks.pushToast).not.toHaveBeenCalled()
  })

  it('keeps local rows when the session belongs to another user', async () => {
    await localDb.put('todos', todo('a', 1))
    mocks.getSession = () => Promise.resolve({ data: { session: { user: { id: 'other' } } } })
    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.rows.map(r => r.id)).toEqual(['a'])
    expect((await localDb.getAll('todos', 'u1')).length).toBe(1)
  })

  it('does not wipe local rows when an empty answer arrives after the session was lost', async () => {
    await localDb.put('todos', todo('a', 1))
    let calls = 0
    mocks.getSession = () =>
      Promise.resolve({ data: { session: ++calls === 1 ? ({ user: { id: 'u1' } } as unknown) : null } })
    const { result } = renderTable()
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.rows.map(r => r.id)).toEqual(['a'])
    expect((await localDb.getAll('todos', 'u1')).length).toBe(1)
  })

  it('replaces local rows with an empty list when the session is valid (everything was deleted)', async () => {
    await localDb.put('todos', todo('a', 1))
    const { result } = renderTable()
    await waitFor(() => expect(result.current.rows).toEqual([]))
    await waitFor(async () => expect(await localDb.getAll('todos', 'u1')).toEqual([]))
  })

  it('does not write a fetch result to the local database after clearAll (sign-out)', async () => {
    let release!: (value: { data: Todo[]; error: null }) => void
    mocks.selectResult = () => new Promise(resolve => (release = resolve))
    const { result } = renderTable()
    await waitFor(() => expect(release).toBeDefined())

    await act(async () => {
      await localDb.clearAll()
      release({ data: [todo('z', 1)], error: null })
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    // Let the (skipped) mirror write settle before checking.
    await localDb.getAll('todos', 'u1')
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
  })

  it('keeps local rows and toasts when the fetch fails while online', async () => {
    await localDb.put('todos', todo('a', 1))
    mocks.selectResult = () => Promise.resolve({ data: [], error: { message: 'boom' } })

    const { result } = renderTable()

    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledTimes(1))
    expect(result.current.rows.map(r => r.id)).toEqual(['a'])
    expect((await localDb.getAll('todos', 'u1')).length).toBe(1)
  })

  it('keeps local rows, skips the network and shows no toast while offline', async () => {
    setOnline(false)
    await localDb.put('todos', todo('a', 1))
    const select = vi.fn(() => Promise.resolve({ data: [], error: { message: 'offline' } }))
    mocks.selectResult = select

    const { result } = renderTable()

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.rows.map(r => r.id)).toEqual(['a'])
    expect(select).not.toHaveBeenCalled()
    expect(mocks.pushToast).not.toHaveBeenCalled()
  })

  it('stops loading with no rows when offline and nothing is stored', async () => {
    setOnline(false)
    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.rows).toEqual([])
    expect(mocks.pushToast).not.toHaveBeenCalled()
  })

  it('does not toast when a fetch fails and the browser reports offline', async () => {
    await localDb.put('todos', todo('a', 1))
    const select = vi.fn(() => {
      setOnline(false)
      return Promise.resolve({ data: [], error: { message: 'network' } })
    })
    mocks.selectResult = select

    const { result } = renderTable()

    await waitFor(() => expect(select).toHaveBeenCalled())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.rows.map(r => r.id)).toEqual(['a'])
    expect(mocks.pushToast).not.toHaveBeenCalled()
  })

  it('refetches when the browser comes back online', async () => {
    setOnline(false)
    await localDb.put('todos', todo('a', 1))
    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))

    mocks.selectResult = () => Promise.resolve({ data: [todo('a', 1), todo('b', 2)], error: null })
    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })

    await waitFor(() => expect(result.current.rows.map(r => r.id)).toEqual(['a', 'b']))
  })

  describe('local-first writes', () => {
    const outbox = async () =>
      (await localDb.outboxList('u1')).map(e => ({ op: e.op, id: e.row_id, payload: e.payload }))
    const stored = async () => (await localDb.getAll<Todo>('todos', 'u1')).map(r => `${r.id}:${r.title}`).sort()

    it('create shows the row at once, stores it locally and queues an insert, without any network call', async () => {
      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      let created!: Todo & { created_at: string; description: null; completed: boolean }
      await act(async () => {
        created = (await result.current.create({ id: 'fixed', title: 'n' })) as typeof created
      })

      expect(created).toMatchObject({ id: 'fixed', user_id: 'u1', title: 'n', description: null, completed: false })
      expect(created.created_at).toEqual(expect.any(String))
      expect(result.current.rows.map(r => r.id)).toEqual(['fixed'])
      expect(await stored()).toEqual(['fixed:n'])
      // Only what the caller gave, plus id, user and creation time: no made-up defaults.
      expect(await outbox()).toEqual([
        {
          op: 'insert',
          id: 'fixed',
          payload: { id: 'fixed', user_id: 'u1', title: 'n', created_at: created.created_at },
        },
      ])
      expect(mocks.writes).toEqual([])
    })

    it('create makes an id when none is given', async () => {
      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      await act(async () => {
        const row = await result.current.create({ title: 'n', position: undefined } as never)
        expect(row.id).toMatch(/^[0-9a-f-]{36}$/)
      })
      expect((await outbox())[0].payload).not.toHaveProperty('position')
    })

    it('update merges into the local row and queues only the changed fields', async () => {
      await localDb.put('todos', todo('a', 1))
      mocks.selectResult = () => Promise.resolve({ data: [todo('a', 1)], error: null })
      const { result } = renderTable()
      await waitFor(() => expect(result.current.rows.map(r => r.id)).toEqual(['a']))
      await act(async () => {
        const updated = await result.current.update('a', { title: 'renamed' })
        expect(updated).toEqual({ ...todo('a', 1), title: 'renamed' })
      })
      expect(result.current.rows[0].title).toBe('renamed')
      expect(await stored()).toEqual(['a:renamed'])
      expect(await outbox()).toEqual([{ op: 'update', id: 'a', payload: { title: 'renamed' } }])
    })

    it('update of a row this device does not have still queues the update by id, with no toast and no local row', async () => {
      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      await act(async () => {
        await result.current.update('nope', { title: 'x' })
        await result.current.update('nope2', { title: 'y' }, { silent: true })
      })
      expect(mocks.pushToast).not.toHaveBeenCalled()
      expect(await outbox()).toEqual([
        { op: 'update', id: 'nope', payload: { title: 'x' } },
        { op: 'update', id: 'nope2', payload: { title: 'y' } },
      ])
      expect(result.current.rows).toEqual([])
      expect(await stored()).toEqual([])
    })

    it('update finds a row only the local database has, and writes it back before queuing', async () => {
      await localDb.put('todos', todo('a', 1))
      mocks.selectResult = () => new Promise(() => {})
      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      // Not in the shared cache: drop it so the update has to read the local copy.
      clearTableCache()
      const other = renderTable()
      await act(async () => {
        await other.result.current.update('a', { title: 'renamed' })
      })
      expect(await stored()).toEqual(['a:renamed'])
      expect(await outbox()).toEqual([{ op: 'update', id: 'a', payload: { title: 'renamed' } }])
    })

    it('update does not bring back a row that was deleted while it read the local copy', async () => {
      await localDb.put('todos', todo('a', 1))
      mocks.selectResult = () => new Promise(() => {})
      const { result } = renderTable()
      await waitFor(() => expect(result.current.rows.map(r => r.id)).toEqual(['a']))
      clearTableCache()
      const other = renderTable()
      await act(async () => {
        const updating = other.result.current.update('a', { title: 'late' })
        await result.current.remove('a')
        await updating
      })
      expect(await stored()).toEqual([])
    })

    it('remove drops the row locally and queues a delete; deleting a never-sent row queues nothing', async () => {
      await localDb.put('todos', todo('a', 1))
      mocks.selectResult = () => Promise.resolve({ data: [todo('a', 1)], error: null })
      const { result } = renderTable()
      await waitFor(() => expect(result.current.rows.map(r => r.id)).toEqual(['a']))
      await act(async () => {
        await result.current.remove('a')
        await result.current.create({ id: 'b', title: 'b' })
        await result.current.remove('b')
      })
      expect(result.current.rows).toEqual([])
      expect(await stored()).toEqual([])
      expect(await outbox()).toEqual([{ op: 'delete', id: 'a', payload: {} }])
    })

    it('undoes the local change and toasts when the change cannot be queued', async () => {
      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      vi.spyOn(syncEngine, 'enqueue').mockRejectedValue(new Error('no storage'))
      await act(async () => {
        await expect(result.current.create({ title: 'x' })).rejects.toThrow('no storage')
      })
      expect(result.current.rows).toEqual([])
      expect(mocks.pushToast).toHaveBeenCalledTimes(1)
    })

    it('sends the queued writes later, with the client ids, and refetches once they are drained', async () => {
      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      syncEngine.startSync('u1')
      mocks.selectResult = () => Promise.resolve({ data: [{ ...todo('fixed', 1), title: 'from server' }], error: null })

      await act(async () => {
        await result.current.create({ id: 'fixed', title: 'n' })
      })

      await waitFor(() => expect(result.current.rows.map(r => r.title)).toEqual(['from server']))
      expect(mocks.writes).toEqual([expect.objectContaining({ table: 'todos', op: 'upsert' })])
      expect(await localDb.outboxCount('u1')).toBe(0)
      expect(await stored()).toEqual(['fixed:from server'])
    })

    it('toasts once and refetches when the server refuses a queued write for good', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      const select = vi.fn(() => Promise.resolve({ data: [], error: null }))
      mocks.selectResult = select
      mocks.writeResult = () => Promise.resolve({ error: { message: 'rls', code: '42501' }, status: 403 })
      syncEngine.startSync('u1')

      await act(async () => {
        await result.current.create({ id: 'fixed', title: 'n' })
      })

      await waitFor(() => expect(result.current.rows).toEqual([]))
      expect(select).toHaveBeenCalled()
      expect(mocks.pushToast).toHaveBeenCalledTimes(1)
      expect(mocks.pushToast).toHaveBeenCalledWith("Couldn't save a change to your task, so it was undone.")
      expect(await stored()).toEqual([])
    })
  })

  it('names focus sessions and recurring-event changes in the undone toast', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.writeResult = () => Promise.resolve({ error: { message: 'rls', code: '42501' }, status: 403 })
    syncEngine.startSync('u1')
    const { result } = renderHook(() => useSupabaseTable<{ id: string }>('focus_sessions', 'start_time', false))
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.create({ id: 'f1' })
    })
    await waitFor(() =>
      expect(mocks.pushToast).toHaveBeenCalledWith("Couldn't save a change to your focus session, so it was undone."),
    )
    mocks.pushToast.mockReset()
    const exc = renderHook(() => useSupabaseTable<{ id: string }>('recurrence_exceptions', 'exception_date'))
    await waitFor(() => expect(exc.result.current.loading).toBe(false))
    await act(async () => {
      await exc.result.current.create({ id: 'r1' })
    })
    await waitFor(() =>
      expect(mocks.pushToast).toHaveBeenCalledWith(
        "Couldn't save a change to your recurring-event change, so it was undone.",
      ),
    )
  })

  describe('network answers versus local edits', () => {
    it('discards a fetch that was in flight while a local change was made', async () => {
      await localDb.put('todos', todo('a', 1))
      let release!: (value: { data: Todo[]; error: null }) => void
      const select = vi.fn(() => new Promise<{ data: Todo[]; error: null }>(resolve => (release = resolve)))
      mocks.selectResult = select as never
      const { result } = renderTable()
      await waitFor(() => expect(release).toBeDefined())

      await act(async () => {
        await result.current.update('a', { title: 'edited' })
      })
      // The answer was computed before the edit, so it still has the old title.
      await act(async () => release({ data: [todo('a', 1)], error: null }))

      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(result.current.rows.map(r => r.title)).toEqual(['edited'])
      expect((await localDb.getAll<Todo>('todos', 'u1')).map(r => r.title)).toEqual(['edited'])
    })

    it('does not fetch or replace local rows while the outbox holds writes for the table', async () => {
      await localDb.put('todos', todo('a', 1))
      await syncEngine.enqueue({
        user_id: 'u1',
        table: 'todos',
        op: 'update',
        row_id: 'a',
        payload: { title: 'edited offline' },
      })
      await localDb.put('todos', { ...todo('a', 1), title: 'edited offline' } as Todo)
      const select = vi.fn(() => Promise.resolve({ data: [], error: null }))
      mocks.selectResult = select

      const { result } = renderTable()
      await waitFor(() => expect(result.current.loading).toBe(false))
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })

      expect(select).not.toHaveBeenCalled()
      expect(result.current.rows.map(r => r.title)).toEqual(['edited offline'])
      expect((await localDb.getAll<Todo>('todos', 'u1')).map(r => r.title)).toEqual(['edited offline'])
    })

    it('discards an answer when another tab queued a write for the table during the request', async () => {
      await localDb.put('todos', todo('a', 1))
      let release!: (value: { data: Todo[]; error: null }) => void
      mocks.selectResult = (() => new Promise(resolve => (release = resolve))) as never
      const { result } = renderTable()
      await waitFor(() => expect(release).toBeDefined())

      await syncEngine.enqueue({ user_id: 'u1', table: 'todos', op: 'delete', row_id: 'a', payload: {} })
      await act(async () => release({ data: [], error: null }))

      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(result.current.rows.map(r => r.id)).toEqual(['a'])
      expect((await localDb.getAll('todos', 'u1')).length).toBe(1)
    })
  })

  it('upsert works in guest mode: by composite key in memory, no queue and no sign-in', async () => {
    mocks.user = null
    mocks.isGuest = true
    const { result } = renderHook(() => useSupabaseTable<Todo & { day: string }>('todos', 'position', true))
    await waitFor(() => expect(result.current.loading).toBe(false))
    let first!: Todo & { day: string }
    await act(async () => {
      first = await result.current.upsert({ title: 'a', day: 'd1' } as never, 'day')
      await result.current.upsert({ title: 'b', day: 'd2' } as never, 'day')
      await result.current.upsert({ title: 'a2', day: 'd1' } as never, 'day')
    })
    expect(result.current.rows.map(r => `${r.id === first.id ? 'first' : 'other'}:${r.title}`)).toEqual([
      'first:a2',
      'other:b',
    ])
    expect(await localDb.outboxCount('u1')).toBe(0)
  })

  it('never touches the local database in guest mode', async () => {
    mocks.user = null
    mocks.isGuest = true
    const spies = (['getAll', 'replaceAll', 'put', 'putMany', 'remove'] as const).map(name => vi.spyOn(localDb, name))

    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      const created = await result.current.create({ title: 'g' })
      await result.current.update(created.id, { title: 'g2' })
      await result.current.remove(created.id)
    })

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})
