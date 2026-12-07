import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as localDb from '../lib/localDb'
import * as syncEngine from '../lib/syncEngine'
import { clearTableCache, queryCache } from '../lib/tableCache'

const mocks = vi.hoisted(() => ({ isGuest: false }))

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } }) },
    from: () => ({
      select: () => ({
        eq: () => ({ order: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
      }),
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
  const value = { pushToast: vi.fn() }
  return { useToast: () => value }
})

import { useSubjects } from '../hooks/useSubjects'
import { useSubsections } from '../hooks/useSubsections'
import { useFocusSessions } from '../hooks/useFocusSessions'

const ses = (id: string, subjectId: string) => ({
  id,
  user_id: 'u1',
  subject_id: subjectId,
  subsection_id: null,
  start_time: '2026-01-01T00:00:00Z',
  end_time: null,
  duration_seconds: null,
  created_at: 'x',
})
const sub = (id: string, subjectId: string) => ({ id, user_id: 'u1', subject_id: subjectId, name: id, created_at: 'x' })

describe('useSubjects deleteSubject', () => {
  beforeEach(async () => {
    mocks.isGuest = false
    syncEngine.stopSync()
    clearTableCache()
    await localDb.clearOutbox()
    await localDb.clearAll()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("also removes the subject's subsections locally (the server cascades them) and queues only the subject delete", async () => {
    await localDb.putMany('subjects', [
      { id: 's1', user_id: 'u1' },
      { id: 's2', user_id: 'u1' },
    ])
    await localDb.putMany('subsections', [sub('a', 's1'), sub('b', 's1'), sub('c', 's2')])
    queryCache.set('subsections:created_at:asc', [sub('a', 's1'), sub('b', 's1'), sub('c', 's2')])
    const { result } = renderHook(() => useSubjects())
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.deleteSubject('s1')
    })

    expect((await localDb.getAll<{ id: string }>('subsections', 'u1')).map(s => s.id)).toEqual(['c'])
    expect((queryCache.get('subsections:created_at:asc') as { id: string }[]).map(s => s.id)).toEqual(['c'])
    expect((await localDb.outboxList('u1')).map(e => `${e.op}:${e.table}:${e.row_id}`)).toEqual(['delete:subjects:s1'])
  })

  it('drops unsent subsection creates for the deleted subject', async () => {
    await localDb.putMany('subjects', [{ id: 's1', user_id: 'u1' }])
    const { result } = renderHook(() => useSubjects())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await syncEngine.enqueue({
      user_id: 'u1',
      table: 'subsections',
      op: 'insert',
      row_id: 'a',
      payload: { id: 'a', subject_id: 's1' },
    })
    await act(async () => {
      await result.current.deleteSubject('s1')
    })
    expect((await localDb.outboxList('u1')).map(e => e.table)).toEqual(['subjects'])
  })

  it("removes the subject's focus sessions from state, cache and the local database, keeps others", async () => {
    await localDb.putMany('subjects', [{ id: 's1', user_id: 'u1' }])
    await localDb.putMany('focus_sessions', [ses('f1', 's1'), ses('f2', 's2')])
    queryCache.set('focus_sessions:start_time:desc', [ses('f1', 's1'), ses('f2', 's2')])
    const { result } = renderHook(() => useSubjects())
    await waitFor(() => expect(result.current.loading).toBe(false))
    const sessions = renderHook(() => useFocusSessions())
    await waitFor(() => expect(sessions.result.current.sessions).toHaveLength(2))

    await act(async () => {
      await result.current.deleteSubject('s1')
    })

    expect((await localDb.getAll<{ id: string }>('focus_sessions', 'u1')).map(r => r.id)).toEqual(['f2'])
    expect((queryCache.get('focus_sessions:start_time:desc') as { id: string }[]).map(r => r.id)).toEqual(['f2'])
    await waitFor(() => expect(sessions.result.current.sessions.map(r => r.id)).toEqual(['f2']))
  })

  it('a subject created offline, used by a session and deleted leaves nothing in the outbox', async () => {
    const { result } = renderHook(() => useSubjects())
    await waitFor(() => expect(result.current.loading).toBe(false))
    const sessions = renderHook(() => useFocusSessions())
    await waitFor(() => expect(sessions.result.current.loading).toBe(false))
    let subject!: { id: string }
    await act(async () => {
      subject = await result.current.createSubject({ name: 'S' } as never)
      await sessions.result.current.createManualSession(subject.id, '2026-01-01T10:00:00Z', 600)
    })
    expect((await localDb.outboxList('u1')).map(e => e.table)).toEqual(['subjects', 'focus_sessions'])
    await act(async () => {
      await result.current.deleteSubject(subject.id)
    })
    expect(await localDb.outboxList('u1')).toEqual([])
    expect(await localDb.getAll('focus_sessions', 'u1')).toEqual([])
    await waitFor(() => expect(sessions.result.current.sessions).toEqual([]))
  })

  it('leaves guests working in memory only', async () => {
    mocks.isGuest = true
    queryCache.set('subsections:created_at:asc', [sub('a', 's1'), sub('c', 's2')])
    queryCache.set('focus_sessions:start_time:desc', [ses('f1', 's1'), ses('f2', 's2')])
    const { result } = renderHook(() => useSubjects())
    await act(async () => {
      await result.current.deleteSubject('s1')
    })
    expect((queryCache.get('subsections:created_at:asc') as { id: string }[]).map(r => r.id)).toEqual(['c'])
    expect((queryCache.get('focus_sessions:start_time:desc') as { id: string }[]).map(r => r.id)).toEqual(['f2'])
    expect(await localDb.outboxCount('u1')).toBe(0)
  })
})

describe('useSubsections deleteSubsection', () => {
  beforeEach(async () => {
    mocks.isGuest = false
    syncEngine.stopSync()
    clearTableCache()
    await localDb.clearOutbox()
    await localDb.clearAll()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the sessions but clears their subsection locally and in queued writes', async () => {
    await localDb.putMany('subsections', [sub('a', 's1'), sub('b', 's1')])
    const linked = [
      { ...ses('f1', 's1'), subsection_id: 'a' },
      { ...ses('f2', 's1'), subsection_id: 'b' },
    ]
    await localDb.putMany('focus_sessions', linked)
    await syncEngine.enqueue({
      user_id: 'u1',
      table: 'focus_sessions',
      op: 'insert',
      row_id: 'f3',
      payload: { id: 'f3', subject_id: 's1', subsection_id: 'a' },
    })
    await syncEngine.enqueue({
      user_id: 'u1',
      table: 'focus_sessions',
      op: 'update',
      row_id: 'f9',
      payload: { subsection_id: 'b' },
    })
    const { result } = renderHook(() => useSubsections())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.deleteSubsection('a')
    })

    const stored = await localDb.getAll<{ id: string; subsection_id: string | null }>('focus_sessions', 'u1')
    expect(stored.map(r => `${r.id}:${r.subsection_id}`).sort()).toEqual(['f1:null', 'f2:b'])
    const entries = await localDb.outboxList('u1')
    expect(entries.map(e => `${e.op}:${e.table}:${e.row_id}:${e.payload.subsection_id ?? 'null'}`)).toEqual([
      'insert:focus_sessions:f3:null',
      'update:focus_sessions:f9:b',
      'delete:subsections:a:null',
    ])
  })

  it('a subsection created offline and deleted leaves queued sessions pointing at nothing', async () => {
    const { result } = renderHook(() => useSubsections())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let created!: { id: string }
    await act(async () => {
      created = await result.current.createSubsection({ subject_id: 's1', name: 'x' } as never)
    })
    await syncEngine.enqueue({
      user_id: 'u1',
      table: 'focus_sessions',
      op: 'insert',
      row_id: 'f1',
      payload: { id: 'f1', subject_id: 's1', subsection_id: created.id },
    })
    await act(async () => {
      await result.current.deleteSubsection(created.id)
    })
    const entries = await localDb.outboxList('u1')
    expect(entries.map(e => `${e.op}:${e.table}`)).toEqual(['insert:focus_sessions'])
    expect(entries[0].payload.subsection_id).toBeNull()
  })
})
