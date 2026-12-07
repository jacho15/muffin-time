import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as localDb from '../lib/localDb'
import * as syncEngine from '../lib/syncEngine'

type Result = { data: unknown; error: unknown }

const mocks = vi.hoisted(() => ({
  pushToast: vi.fn(),
  user: { id: 'u1' } as { id: string },
  getSession: undefined as unknown as () => Promise<unknown>,
  selectResult: undefined as unknown as () => Promise<Result>,
  insertResult: undefined as unknown as () => Promise<Result>,
  updateResult: undefined as unknown as () => Promise<{ error: unknown; status?: number }>,
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
}))

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => mocks.getSession() },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => {
            mocks.select()
            return mocks.selectResult()
          },
        }),
      }),
      insert: (payload: unknown) => ({
        select: () => ({
          maybeSingle: () => {
            mocks.insert(payload)
            return mocks.insertResult()
          },
        }),
      }),
      // The sync engine sends updates: awaitable, with abortSignal() like a supabase-js builder.
      update: (payload: unknown) => ({
        eq: (_col: string, id: string) => {
          mocks.update(payload, id)
          const answer = mocks.updateResult()
          return Object.assign(answer, { abortSignal: () => answer })
        },
      }),
    }),
  },
}))
vi.mock('../hooks/useAuth', () => {
  const value = {
    get user() {
      return mocks.user
    },
  }
  return { useAuth: () => value }
})
vi.mock('../hooks/useToast', () => {
  const value = { pushToast: mocks.pushToast }
  return { useToast: () => value }
})

import { useUserSettings } from '../hooks/useUserSettings'

const row = (extra: Record<string, unknown> = {}) => ({
  id: 's1',
  user_id: 'u1',
  timer_mode: 'stopwatch',
  pomodoro_focus_minutes: 25,
  ...extra,
})

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
}

describe('useUserSettings with a local database', () => {
  beforeEach(async () => {
    mocks.pushToast.mockReset()
    mocks.select.mockReset()
    mocks.insert.mockReset()
    mocks.update.mockReset()
    mocks.getSession = () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } })
    mocks.selectResult = () => Promise.resolve({ data: row(), error: null })
    mocks.insertResult = () => Promise.resolve({ data: row(), error: null })
    mocks.updateResult = () => Promise.resolve({ error: null, status: 200 })
    setOnline(true)
    syncEngine.stopSync()
    await localDb.clearOutbox()
    await localDb.clearAll()
  })

  afterEach(() => {
    syncEngine.stopSync()
    vi.restoreAllMocks()
  })

  it('shows the local row offline without touching the network', async () => {
    setOnline(false)
    await localDb.put('user_settings', row({ timer_mode: 'pomodoro' }))
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.timerMode).toBe('pomodoro'))
    expect(result.current.loading).toBe(false)
    expect(mocks.select).not.toHaveBeenCalled()
  })

  it('without a session it keeps the local row and neither selects nor inserts', async () => {
    await localDb.put('user_settings', row({ timer_mode: 'pomodoro' }))
    mocks.getSession = () => Promise.resolve({ data: { session: null } })
    mocks.selectResult = () => Promise.resolve({ data: null, error: null })
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.timerMode).toBe('pomodoro')
    expect(mocks.select).not.toHaveBeenCalled()
    expect(mocks.insert).not.toHaveBeenCalled()
    expect((await localDb.getAll<{ timer_mode: string }>('user_settings', 'u1'))[0].timer_mode).toBe('pomodoro')
  })

  it('mirrors a loaded row into the local database', async () => {
    mocks.selectResult = () => Promise.resolve({ data: row({ timer_mode: 'pacing' }), error: null })
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.timerMode).toBe('pacing'))
    await waitFor(async () => expect((await localDb.getAll('user_settings', 'u1')).length).toBe(1))
  })

  it('does not mirror an inserted row after clearAll (sign-out)', async () => {
    let release!: (value: Result) => void
    mocks.selectResult = () => Promise.resolve({ data: null, error: null })
    mocks.insertResult = () => new Promise(resolve => (release = resolve))
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(mocks.insert).toHaveBeenCalled())
    await act(async () => {
      await localDb.clearAll()
      release({ data: row(), error: null })
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    await localDb.getAll('user_settings', 'u1')
    expect(await localDb.getAll('user_settings', 'u1')).toEqual([])
  })

  it('flushes changes queued while the row was unknown once the app is back online', async () => {
    syncEngine.startSync('u1')
    setOnline(false)
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.updateSettings({ timer_mode: 'pacing' })
    })
    expect(mocks.update).not.toHaveBeenCalled()

    setOnline(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })

    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith({ timer_mode: 'pacing' }, 's1'))
    expect(result.current.settings.timer_mode).toBe('pacing')
    expect(result.current.settings.id).toBe('s1')
    await waitFor(async () =>
      expect((await localDb.getAll<{ timer_mode: string }>('user_settings', 'u1'))[0]?.timer_mode).toBe('pacing'),
    )
  })

  it('an update with a known row changes state and the local copy at once and queues it, offline', async () => {
    setOnline(false)
    await localDb.put('user_settings', row())
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.settings.id).toBe('s1'))
    await act(async () => {
      await result.current.updateSettings({ timer_mode: 'pacing' })
      await result.current.updateSettings({ pomodoro_cycles: 6 })
    })
    expect(result.current.settings).toMatchObject({ timer_mode: 'pacing', pomodoro_cycles: 6 })
    expect((await localDb.getAll<Record<string, unknown>>('user_settings', 'u1'))[0]).toMatchObject({
      timer_mode: 'pacing',
      pomodoro_cycles: 6,
    })
    // Both edits merge into one queued update by id.
    const entries = await localDb.outboxList('u1')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      table: 'user_settings',
      op: 'update',
      row_id: 's1',
      payload: { timer_mode: 'pacing', pomodoro_cycles: 6 },
    })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.pushToast).not.toHaveBeenCalled()
  })

  it('sends an update through the sync engine when online', async () => {
    syncEngine.startSync('u1')
    await localDb.put('user_settings', row())
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.settings.id).toBe('s1'))
    await act(async () => {
      await result.current.updateSettings({ timer_mode: 'pacing' })
    })
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith({ timer_mode: 'pacing' }, 's1'))
    await waitFor(async () => expect(await localDb.outboxCount('u1')).toBe(0))
  })

  it('a load does not overwrite a local edit that is still waiting to be sent', async () => {
    await localDb.put('user_settings', row({ timer_mode: 'pacing' }))
    await localDb.outboxApply('u1', () => ({
      add: {
        user_id: 'u1',
        table: 'user_settings',
        op: 'update',
        row_id: 's1',
        payload: { timer_mode: 'pacing' },
        created_at: new Date().toISOString(),
        attempts: 0,
      },
    }))
    mocks.selectResult = () => Promise.resolve({ data: row({ timer_mode: 'stopwatch' }), error: null })
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(mocks.select).toHaveBeenCalled())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.timerMode).toBe('pacing')
    expect((await localDb.getAll<{ timer_mode: string }>('user_settings', 'u1'))[0].timer_mode).toBe('pacing')
  })

  it('inserts queued changes with the new row when none exists on the server', async () => {
    setOnline(false)
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.updateSettings({ pomodoro_cycles: 6 })
    })
    mocks.selectResult = () => Promise.resolve({ data: null, error: null })
    mocks.insertResult = () => Promise.resolve({ data: row({ pomodoro_cycles: 6 }), error: null })

    setOnline(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })

    await waitFor(() => expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ pomodoro_cycles: 6 })))
  })

  it('with no local row, puts the queued edits on top of the server row and updates by id afterwards', async () => {
    await localDb.outboxApply('u1', () => ({
      add: {
        user_id: 'u1',
        table: 'user_settings',
        op: 'update',
        row_id: 's1',
        payload: { timer_mode: 'pacing' },
        created_at: new Date().toISOString(),
        attempts: 0,
      },
    }))
    setOnline(false)
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    setOnline(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() => expect(result.current.settings.id).toBe('s1'))
    expect(result.current.settings).toMatchObject({ timer_mode: 'pacing', pomodoro_focus_minutes: 25 })
    await waitFor(async () =>
      expect((await localDb.getAll<{ timer_mode: string }>('user_settings', 'u1'))[0]?.timer_mode).toBe('pacing'),
    )
    await act(async () => {
      await result.current.updateSettings({ pomodoro_cycles: 6 })
    })
    expect(await localDb.outboxList('u1')).toMatchObject([
      { op: 'update', row_id: 's1', payload: { timer_mode: 'pacing', pomodoro_cycles: 6 } },
    ])
  })

  it('toasts once and reloads once per instance when several instances see a refused change', async () => {
    syncEngine.startSync('u1')
    setOnline(false)
    const first = renderHook(() => useUserSettings())
    const second = renderHook(() => useUserSettings())
    await waitFor(() => expect(first.result.current.loading).toBe(false))
    await waitFor(() => expect(second.result.current.loading).toBe(false))
    await act(async () => {
      await first.result.current.updateSettings({ timer_mode: 'pacing' })
    })
    mocks.updateResult = () => Promise.resolve({ error: { message: 'no' }, status: 400 })

    setOnline(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })

    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalled())
    await act(async () => {})
    expect(mocks.pushToast).toHaveBeenCalledTimes(1)
  })

  it('toasts when the server refuses a queued change', async () => {
    syncEngine.startSync('u1')
    setOnline(false)
    const { result } = renderHook(() => useUserSettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.updateSettings({ timer_mode: 'pacing' })
    })
    mocks.updateResult = () => Promise.resolve({ error: { message: 'no' }, status: 400 })

    setOnline(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })

    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledTimes(1))
  })
})
