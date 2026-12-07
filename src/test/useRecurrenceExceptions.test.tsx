import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as localDb from '../lib/localDb'
import * as syncEngine from '../lib/syncEngine'
import { clearTableCache } from '../lib/tableCache'

type Exc = {
  id: string
  user_id: string
  parent_type: string
  parent_id: string
  exception_date: string
  exception_type: string
  overrides: unknown
  created_at: string
}

const mocks = vi.hoisted(() => ({
  isGuest: false,
  pushToast: vi.fn(),
  // A tiny fake of the server's recurrence_exceptions table.
  server: [] as Record<string, unknown>[],
  calls: [] as string[],
}))

const answer = () => Object.assign(Promise.resolve({ error: null, status: 200 }), { abortSignal: () => answer() })

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } }) },
    from: () => ({
      select: () => ({
        eq: () => ({ order: () => ({ limit: () => Promise.resolve({ data: [...mocks.server], error: null }) }) }),
      }),
      upsert: (payload: Record<string, unknown>, opts: { onConflict: string }) => {
        mocks.calls.push(`upsert:${opts.onConflict}:${payload.id}`)
        const cols = opts.onConflict.split(',')
        // Like Postgres: a row with the same key is updated, including its id.
        const hit = mocks.server.find(r => cols.every(c => r[c] === payload[c]))
        if (hit) Object.assign(hit, payload)
        else mocks.server.push({ ...payload })
        return answer()
      },
      delete: () => {
        const filters: Record<string, string> = {}
        const chain = {
          eq: (col: string, val: string) => {
            filters[col] = val
            // A single filter is a delete by id; two are a delete by parent.
            if (col === 'id') {
              mocks.calls.push(`delete:${val}`)
              mocks.server = mocks.server.filter(r => r.id !== val)
              return answer()
            }
            return chain
          },
          abortSignal: () => {
            mocks.calls.push(`delete_where:${filters.parent_type}:${filters.parent_id}`)
            mocks.server = mocks.server.filter(
              r => !(r.parent_type === filters.parent_type && r.parent_id === filters.parent_id),
            )
            return answer()
          },
        }
        return chain
      },
    }),
  },
}))
vi.mock('../hooks/useAuth', () => {
  const value = {
    user: { id: 'u1' },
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

import { useRecurrenceExceptions } from '../hooks/useRecurrenceExceptions'

const exc = (id: string, parentId: string, date: string): Exc => ({
  id,
  user_id: 'u1',
  parent_type: 'todo',
  parent_id: parentId,
  exception_date: date,
  exception_type: 'completed',
  overrides: null,
  created_at: '2026-01-01T00:00:00Z',
})
const input = (parentId: string, date: string) => ({
  parent_type: 'todo',
  parent_id: parentId,
  exception_date: date,
  exception_type: 'completed',
})

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
}

/** Seeds the same rows on the server and in the local copy, as after a normal online session. */
async function seed(rows: Exc[]) {
  mocks.server = rows.map(r => ({ ...r }))
  await localDb.putMany('recurrence_exceptions', rows)
}

async function renderOffline() {
  setOnline(false)
  const hook = renderHook(() => useRecurrenceExceptions())
  await waitFor(() => expect(hook.result.current.loading).toBe(false))
  return hook
}

/** Goes online and waits until the outbox is empty. */
async function replay() {
  setOnline(true)
  syncEngine.startSync('u1')
  await waitFor(async () => expect(await localDb.outboxCount('u1')).toBe(0))
}

describe('useRecurrenceExceptions local-first', () => {
  beforeEach(async () => {
    mocks.isGuest = false
    mocks.pushToast.mockReset()
    mocks.server = []
    mocks.calls = []
    syncEngine.stopSync()
    clearTableCache()
    await localDb.clearOutbox()
    await localDb.clearAll()
  })

  afterEach(() => {
    syncEngine.stopSync()
    vi.restoreAllMocks()
  })

  it('createException reuses the id of the local row for the same occurrence and queues an upsert on its key', async () => {
    await seed([exc('x1', 'p1', '2026-02-01')])
    const { result } = await renderOffline()
    await act(async () => {
      await result.current.createException({ ...input('p1', '2026-02-01'), exception_type: 'edited' })
    })
    expect(result.current.exceptions).toHaveLength(1)
    expect(result.current.exceptions[0]).toMatchObject({ id: 'x1', exception_type: 'edited' })
    const [entry] = await localDb.outboxList('u1')
    expect(entry).toMatchObject({ op: 'upsert', row_id: 'x1', on_conflict: 'parent_type,parent_id,exception_date' })
    expect(mocks.calls).toEqual([])
  })

  it('creates a new row with a client id when the occurrence has none', async () => {
    const { result } = await renderOffline()
    await act(async () => {
      await result.current.createException(input('p1', '2026-02-01'))
    })
    const [row] = result.current.exceptions
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(row.user_id).toBe('u1')
    expect((await localDb.getAll('recurrence_exceptions', 'u1')).length).toBe(1)
  })

  it('uncheck then quick re-check ends with exactly one row, locally and on the server', async () => {
    await seed([exc('x1', 'p1', '2026-02-01')])
    const { result } = await renderOffline()
    await act(async () => {
      await result.current.deleteException('x1')
      await result.current.createException(input('p1', '2026-02-01'))
    })
    expect(result.current.exceptions).toHaveLength(1)
    const localId = result.current.exceptions[0].id
    expect(localId).not.toBe('x1')

    await replay()
    expect(mocks.calls[0]).toBe('delete:x1')
    expect(mocks.server.map(r => r.id)).toEqual([localId])
    await waitFor(() => expect(result.current.exceptions.map(e => e.id)).toEqual([localId]))
  })

  it('check, uncheck, re-check of a new occurrence ends with one row', async () => {
    const { result } = await renderOffline()
    await act(async () => {
      const created = await result.current.createException(input('p1', '2026-02-01'))
      await result.current.deleteException(created.id)
      await result.current.createException(input('p1', '2026-02-01'))
    })
    const finalId = result.current.exceptions[0].id
    await replay()
    expect(mocks.server.map(r => r.id)).toEqual([finalId])
  })

  it('check then uncheck of a new occurrence leaves the server empty', async () => {
    const { result } = await renderOffline()
    await act(async () => {
      const created = await result.current.createException(input('p1', '2026-02-01'))
      await result.current.deleteException(created.id)
    })
    expect(result.current.exceptions).toEqual([])
    // An upsert can't prove the row is new, so the delete is still sent (harmless if the row is absent).
    await replay()
    expect(mocks.server).toEqual([])
  })

  it('edit then delete of a row the server already has still deletes it on the server', async () => {
    await seed([exc('x1', 'p1', '2026-02-01')])
    const { result } = await renderOffline()
    await act(async () => {
      await result.current.createException({ ...input('p1', '2026-02-01'), exception_type: 'edited' })
      await result.current.deleteException('x1')
    })
    await replay()
    expect(mocks.server).toEqual([])
  })

  it('deleteExceptionsForParent removes every row of that parent locally and sends one delete by parent', async () => {
    await seed([exc('a', 'p1', '2026-02-01'), exc('b', 'p1', '2026-02-08'), exc('c', 'p2', '2026-02-01')])
    const { result } = await renderOffline()
    await waitFor(() => expect(result.current.exceptions).toHaveLength(3))
    await act(async () => {
      await result.current.deleteExceptionsForParent('todo', 'p1')
    })
    expect(result.current.exceptions.map(e => e.id)).toEqual(['c'])
    expect((await localDb.getAll<Exc>('recurrence_exceptions', 'u1')).map(e => e.id)).toEqual(['c'])
    expect((await localDb.outboxList('u1')).map(e => `${e.op}:${e.row_id}`)).toEqual(['delete_where:todo:p1'])
    await replay()
    expect(mocks.calls).toEqual(['delete_where:todo:p1'])
    expect(mocks.server.map(r => r.id)).toEqual(['c'])
  })

  it('deleteExceptionsForParent also removes server rows this device never loaded', async () => {
    mocks.server = [exc('far', 'p1', '2020-01-01'), exc('keep', 'p2', '2020-01-01')]
    const { result } = await renderOffline()
    await act(async () => {
      await result.current.deleteExceptionsForParent('todo', 'p1')
    })
    await replay()
    expect(mocks.server.map(r => r.id)).toEqual(['keep'])
  })

  it('deleteExceptionsForParent cancels queued writes for the removed rows and reads rows the list did not show', async () => {
    await seed([exc('old', 'p1', '2026-02-01')])
    const { result } = await renderOffline()
    await act(async () => {
      await result.current.createException({ ...input('p1', '2026-02-08') }) // queued upsert, new row
      await result.current.createException({ ...input('p1', '2026-02-01'), exception_type: 'edited' }) // queued upsert on old
    })
    // A row only the local database has (never shown in this list).
    await localDb.put('recurrence_exceptions', exc('hidden', 'p1', '2026-03-01'))
    await act(async () => {
      await result.current.deleteExceptionsForParent('todo', 'p1')
    })
    expect(result.current.exceptions).toEqual([])
    expect(await localDb.getAll('recurrence_exceptions', 'u1')).toEqual([])
    expect((await localDb.outboxList('u1')).map(e => e.op)).toEqual(['delete_where'])
    await replay()
    expect(mocks.server).toEqual([])
  })

  it('removes rows of the parent in guest mode without queuing', async () => {
    mocks.isGuest = true
    const { result } = renderHook(() => useRecurrenceExceptions())
    await act(async () => {
      await result.current.createException(input('p1', '2026-02-01'))
      await result.current.createException(input('p2', '2026-02-01'))
    })
    expect(result.current.exceptions).toHaveLength(2)
    await act(async () => {
      await result.current.deleteExceptionsForParent('todo', 'p1')
    })
    expect(result.current.exceptions.map(e => e.parent_id)).toEqual(['p2'])
    expect(await localDb.outboxCount('u1')).toBe(0)
  })

  it('deleteException removes the row from state at once and queues a delete', async () => {
    await seed([exc('x1', 'p1', '2026-02-01')])
    const { result } = await renderOffline()
    await act(async () => {
      await result.current.deleteException('x1')
    })
    expect(result.current.exceptions).toEqual([])
    expect(await localDb.getAll('recurrence_exceptions', 'u1')).toEqual([])
    expect((await localDb.outboxList('u1'))[0]).toMatchObject({ op: 'delete', row_id: 'x1' })
    expect(mocks.calls).toEqual([])
  })

  it('only changes state in guest mode', async () => {
    mocks.isGuest = true
    const { result } = renderHook(() => useRecurrenceExceptions())
    await result.current.deleteException('x1')
    expect(await localDb.outboxCount('u1')).toBe(0)
    expect(mocks.calls).toEqual([])
  })
})
