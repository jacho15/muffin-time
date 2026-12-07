import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  isGuest: false,
  create: vi.fn(),
  remove: vi.fn(),
  synced: [] as Array<() => void>,
  getSession: vi.fn(),
}))

vi.mock('../lib/supabase', () => ({ supabase: { auth: { getSession: mocks.getSession } } }))
vi.mock('../lib/syncEngine', () => ({
  onTableSynced: (table: string, cb: () => void) => {
    expect(table).toBe('period_logs')
    mocks.synced.push(cb)
    return () => {
      mocks.synced = mocks.synced.filter(c => c !== cb)
    }
  },
}))
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ isGuest: mocks.isGuest }) }))
vi.mock('../hooks/useSupabaseTable', () => ({
  useSupabaseTable: () => ({
    rows: [],
    loading: false,
    refetch: vi.fn(),
    create: mocks.create,
    update: vi.fn(),
    remove: mocks.remove,
  }),
}))

import { usePeriodLogs } from '../hooks/usePeriodLogs'

const drain = () => mocks.synced.forEach(cb => cb())

describe('usePeriodLogs cycle-notify ping', () => {
  const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')))

  beforeEach(() => {
    vi.stubEnv('PROD', true)
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockClear()
    mocks.isGuest = false
    mocks.synced = []
    mocks.create.mockReset().mockResolvedValue({ id: 'p1' })
    mocks.remove.mockReset().mockResolvedValue(undefined)
    mocks.getSession.mockReset().mockResolvedValue({ data: { session: { access_token: 'tok' } } })
  })

  afterEach(() => {
    // Let a still-waiting ping from a test finish, so the module state starts clean.
    drain()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('pings only once the period_logs outbox has drained, once for several edits', async () => {
    const { result } = renderHook(() => usePeriodLogs())
    await result.current.createLog({ date: '2026-01-01' } as never)
    await result.current.deleteLog('p1')
    await result.current.createLog({ date: '2026-01-02' } as never)

    expect(mocks.synced).toHaveLength(1)
    expect(mocks.getSession).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()

    drain()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledWith('/api/cycle-notify', { headers: { Authorization: 'Bearer tok' } })
    expect(mocks.synced).toHaveLength(0)

    // The next edit waits for the next drain.
    await result.current.createLog({ date: '2026-01-03' } as never)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    drain()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('does not wait or ping for a guest', async () => {
    mocks.isGuest = true
    const { result } = renderHook(() => usePeriodLogs())
    await result.current.createLog({ date: '2026-01-01' } as never)
    await result.current.deleteLog('p1')
    expect(mocks.synced).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not ping when the write fails', async () => {
    mocks.create.mockRejectedValue(new Error('no space'))
    const { result } = renderHook(() => usePeriodLogs())
    await expect(result.current.createLog({ date: '2026-01-01' } as never)).rejects.toThrow('no space')
    expect(mocks.synced).toHaveLength(0)
  })
})
