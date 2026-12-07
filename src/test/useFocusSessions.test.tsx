import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as localDb from '../lib/localDb'
import * as syncEngine from '../lib/syncEngine'
import { clearTableCache } from '../lib/tableCache'

type Write = { table: string; op: string; payload?: Record<string, unknown>; id?: string }

const mocks = vi.hoisted(() => ({
  writes: [] as unknown[],
  pushToast: vi.fn(),
}))

// Writes resolve like a supabase-js builder: awaitable, with a no-op abortSignal().
const answer = () => Object.assign(Promise.resolve({ error: null, status: 200 }), { abortSignal: () => answer() })

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } }) },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({ order: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
      }),
      upsert: (payload: Record<string, unknown>) => {
        mocks.writes.push({ table, op: 'upsert', payload })
        return answer()
      },
      update: (payload: Record<string, unknown>) => ({
        eq: (_col: string, id: string) => {
          mocks.writes.push({ table, op: 'update', id, payload })
          return answer()
        },
      }),
      delete: () => ({
        eq: (_col: string, id: string) => {
          mocks.writes.push({ table, op: 'delete', id })
          return answer()
        },
      }),
    }),
  },
}))
vi.mock('../hooks/useAuth', () => {
  const value = { user: { id: 'u1' }, isGuest: false }
  return { useAuth: () => value }
})
vi.mock('../hooks/useToast', () => {
  const value = { pushToast: mocks.pushToast }
  return { useToast: () => value }
})

import { useFocusSessions } from '../hooks/useFocusSessions'
import { useSupabaseTable } from '../hooks/useSupabaseTable'

const writes = () => mocks.writes as Write[]
const outbox = () => localDb.outboxList('u1')
const localSessions = () => localDb.getAll<Record<string, unknown>>('focus_sessions', 'u1')

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
}

describe('useFocusSessions local-first', () => {
  beforeEach(async () => {
    mocks.writes = []
    mocks.pushToast.mockReset()
    syncEngine.stopSync()
    clearTableCache()
    await localDb.clearOutbox()
    await localDb.clearAll()
    setOnline(false)
  })

  afterEach(() => {
    syncEngine.stopSync()
    vi.restoreAllMocks()
  })

  const renderSessions = async () => {
    const hook = renderHook(() => useFocusSessions())
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    return hook
  }

  it('startSession returns at once with a client id, saves locally and queues an insert', async () => {
    const { result } = await renderSessions()
    let row!: { id: string; user_id: string; end_time: string | null }
    await act(async () => {
      row = (await result.current.startSession('sub1', null))!
    })
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(row.user_id).toBe('u1')
    expect(row.end_time).toBeNull()
    expect(result.current.sessions.map(s => s.id)).toEqual([row.id])
    expect((await localSessions()).map(s => s.id)).toEqual([row.id])
    const [entry] = await outbox()
    expect(entry).toMatchObject({ table: 'focus_sessions', op: 'insert', row_id: row.id })
    expect(entry.payload).toMatchObject({ id: row.id, user_id: 'u1', subject_id: 'sub1', subsection_id: null })
    expect(typeof entry.payload.created_at).toBe('string')
    expect(writes()).toEqual([])
  })

  it('endSession folds into the queued insert and updates state and the local copy', async () => {
    const { result } = await renderSessions()
    let id = ''
    await act(async () => {
      id = (await result.current.startSession('sub1'))!.id
      await result.current.endSession(id, 60)
    })
    const entries = await outbox()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ op: 'insert', payload: { duration_seconds: 60 } })
    expect(result.current.sessions[0]).toMatchObject({ id, duration_seconds: 60 })
    expect((await localSessions())[0]).toMatchObject({ id, duration_seconds: 60 })
  })

  it('endSession works for a session that is only in the local database (restored after a reload)', async () => {
    await localDb.put('focus_sessions', {
      id: 'f1',
      user_id: 'u1',
      subject_id: 's',
      start_time: '2026-01-01T00:00:00Z',
    } as never)
    const { result } = renderHook(() => useFocusSessions())
    await act(async () => {
      await result.current.endSession('f1', 90)
    })
    expect(mocks.pushToast).not.toHaveBeenCalled()
    expect((await outbox())[0]).toMatchObject({ op: 'update', row_id: 'f1', payload: { duration_seconds: 90 } })
    expect((await localSessions())[0]).toMatchObject({ id: 'f1', duration_seconds: 90 })
  })

  it('updateSession by id (a grace-period finalize) queues the update when this device has no copy of the row', async () => {
    const { result } = await renderSessions()
    await act(async () => {
      await result.current.updateSession('gone', {
        end_time: '2026-01-01T00:10:00Z',
        duration_seconds: 600,
      })
    })
    expect(mocks.pushToast).not.toHaveBeenCalled()
    expect(await outbox()).toMatchObject([
      { op: 'update', row_id: 'gone', payload: { end_time: '2026-01-01T00:10:00Z', duration_seconds: 600 } },
    ])
    expect(await localSessions()).toEqual([])
    expect(result.current.sessions).toEqual([])
  })

  it('endSession for a row this device does not have queues the update and does not throw', async () => {
    const { result } = await renderSessions()
    await act(async () => {
      await result.current.endSession('gone', 90)
    })
    expect(await outbox()).toMatchObject([{ op: 'update', row_id: 'gone', payload: { duration_seconds: 90 } }])
  })

  it('createManualSession, updateSession and deleteSession all go through the outbox', async () => {
    const { result } = await renderSessions()
    let id = ''
    await act(async () => {
      id = (await result.current.createManualSession('sub1', '2026-01-01T10:00:00.000Z', 600, 'ss1'))!.id
    })
    expect(result.current.sessions[0]).toMatchObject({
      id,
      subsection_id: 'ss1',
      end_time: '2026-01-01T10:10:00.000Z',
      duration_seconds: 600,
    })
    await act(async () => {
      await result.current.updateSession(id, { duration_seconds: 300 })
    })
    expect((await outbox())[0].payload).toMatchObject({ duration_seconds: 300, subject_id: 'sub1' })
    await act(async () => {
      await result.current.deleteSession(id)
    })
    // The row never reached the server, so nothing is left to send.
    expect(await outbox()).toEqual([])
    expect(result.current.sessions).toEqual([])
    expect(await localSessions()).toEqual([])
  })

  it('keeps sessions sorted by start time, newest first', async () => {
    const { result } = await renderSessions()
    await act(async () => {
      await result.current.createManualSession('s', '2026-01-02T00:00:00.000Z', 60)
      await result.current.createManualSession('s', '2026-01-03T00:00:00.000Z', 60)
      await result.current.createManualSession('s', '2026-01-01T00:00:00.000Z', 60)
    })
    expect(result.current.sessions.map(s => s.start_time.slice(0, 10))).toEqual([
      '2026-01-03',
      '2026-01-02',
      '2026-01-01',
    ])
  })

  it('sends a subject created offline before the session that uses it', async () => {
    const { result } = renderHook(() => ({
      subjects: useSupabaseTable<{ id: string }>('subjects', 'created_at'),
      sessions: useFocusSessions(),
    }))
    await waitFor(() => expect(result.current.sessions.loading).toBe(false))
    let subjectId = ''
    await act(async () => {
      subjectId = (await result.current.subjects.create({ name: 'Chem', color: '#fff' } as never)).id
      await result.current.sessions.startSession(subjectId)
    })
    expect((await outbox()).map(e => e.table)).toEqual(['subjects', 'focus_sessions'])

    setOnline(true)
    syncEngine.startSync('u1')
    await waitFor(() => expect(writes()).toHaveLength(2))
    expect(writes().map(w => w.table)).toEqual(['subjects', 'focus_sessions'])
    expect(writes()[0].payload?.id).toBe(subjectId)
    expect(writes()[1].payload?.subject_id).toBe(subjectId)
  })
})
