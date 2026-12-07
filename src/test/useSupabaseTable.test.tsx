import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as localDb from '../lib/localDb'
import { clearTableCache } from '../lib/tableCache'

type Todo = { id: string; user_id: string; title: string; position: number | null }

const mocks = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  isGuest: false,
  pushToast: vi.fn(),
  // What the next select().eq().order().limit() resolves with.
  selectResult: () => Promise.resolve({ data: [] as unknown[], error: null as unknown }),
  insertResult: () => Promise.resolve({ data: null as unknown, error: null as unknown }),
  updateResult: () => Promise.resolve({ data: null as unknown, error: null as unknown }),
  deleteResult: () => Promise.resolve({ error: null as unknown }),
  // What supabase.auth.getSession() resolves with; the default is a valid session for u1.
  getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } as unknown } }),
}))

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => mocks.getSession() },
    from: () => ({
      select: () => ({ eq: () => ({ order: () => ({ limit: () => mocks.selectResult() }) }) }),
      insert: () => ({ select: () => ({ single: () => mocks.insertResult() }) }),
      update: () => ({ eq: () => ({ select: () => ({ single: () => mocks.updateResult() }) }) }),
      delete: () => ({ eq: () => mocks.deleteResult() }),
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
    clearTableCache()
    await localDb.clearAll()
    setOnline(true)
  })

  afterEach(() => {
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

  it('does not mirror a create that resolves after clearAll', async () => {
    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))
    let release!: (value: { data: Todo; error: null }) => void
    mocks.insertResult = () => new Promise(resolve => (release = resolve)) as never
    await act(async () => {
      const pending = result.current.create({ title: 'n' })
      await localDb.clearAll()
      release({ data: todo('n', 1), error: null })
      await pending
    })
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

  it('mirrors successful create, update and remove into the local database', async () => {
    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))
    const ids = async () => (await localDb.getAll<Todo>('todos', 'u1')).map(r => `${r.id}:${r.title}`).sort()

    mocks.insertResult = () => Promise.resolve({ data: todo('n', 1), error: null })
    await act(async () => {
      await result.current.create({ title: 'n' })
    })
    await waitFor(async () => expect(await ids()).toEqual(['n:n']))

    mocks.updateResult = () => Promise.resolve({ data: { ...todo('n', 1), title: 'renamed' }, error: null })
    await act(async () => {
      await result.current.update('n', { title: 'renamed' })
    })
    await waitFor(async () => expect(await ids()).toEqual(['n:renamed']))

    mocks.deleteResult = () => Promise.resolve({ error: null })
    await act(async () => {
      await result.current.remove('n')
    })
    await waitFor(async () => expect(await ids()).toEqual([]))
  })

  it('does not mirror a failed write', async () => {
    const { result } = renderTable()
    await waitFor(() => expect(result.current.loading).toBe(false))
    mocks.insertResult = () => Promise.resolve({ data: null, error: { message: 'no' } })
    await act(async () => {
      await expect(result.current.create({ title: 'x' })).rejects.toBeTruthy()
    })
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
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
