import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import * as localDb from '../lib/localDb'
import { clearTableCache } from '../lib/tableCache'

const mocks = vi.hoisted(() => ({
  updateResult: undefined as unknown as () => Promise<{ data: unknown; error: unknown }>,
}))

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: { getSession: () => Promise.resolve({ data: { session: { user: { id: 'u1' } } } }) },
    from: () => ({
      select: () => ({
        eq: () => ({ order: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
      }),
      update: () => ({ eq: () => ({ select: () => ({ single: () => mocks.updateResult() }) }) }),
    }),
  },
}))
vi.mock('../hooks/useAuth', () => {
  const value = { user: { id: 'u1' }, isGuest: false }
  return { useAuth: () => value }
})
vi.mock('../hooks/useToast', () => {
  const value = { pushToast: vi.fn() }
  return { useToast: () => value }
})

import { useFocusSessions } from '../hooks/useFocusSessions'

const session = { id: 'f1', user_id: 'u1', start_time: '2026-01-01T00:00:00Z', end_time: null }

describe('useFocusSessions mirror', () => {
  beforeEach(async () => {
    clearTableCache()
    await localDb.clearAll()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('mirrors an ended session into the local database', async () => {
    mocks.updateResult = () => Promise.resolve({ data: { ...session, duration_seconds: 60 }, error: null })
    const { result } = renderHook(() => useFocusSessions())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.endSession('f1', 60)
    })
    await waitFor(async () => expect((await localDb.getAll('focus_sessions', 'u1')).length).toBe(1))
  })

  it('does not mirror a session that resolves after clearAll (sign-out)', async () => {
    let release!: (value: { data: unknown; error: unknown }) => void
    mocks.updateResult = () => new Promise(resolve => (release = resolve))
    const { result } = renderHook(() => useFocusSessions())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      const pending = result.current.endSession('f1', 60)
      await localDb.clearAll()
      release({ data: { ...session, duration_seconds: 60 }, error: null })
      await pending
    })
    await localDb.getAll('focus_sessions', 'u1')
    expect(await localDb.getAll('focus_sessions', 'u1')).toEqual([])
  })
})
