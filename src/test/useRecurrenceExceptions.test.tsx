import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import * as localDb from '../lib/localDb'

const mocks = vi.hoisted(() => ({
  isGuest: false,
  pushToast: vi.fn(),
  setRows: vi.fn(),
  deleteCalls: [] as Array<{ table: string; col: string; val: string }>,
  deleteResult: { error: null as unknown },
}))

vi.mock('../lib/supabase', () => ({
  supabase: {
    from: (table: string) => ({
      delete: () => ({
        eq: (col: string, val: string) => {
          mocks.deleteCalls.push({ table, col, val })
          return Promise.resolve(mocks.deleteResult)
        },
      }),
    }),
  },
}))
vi.mock('../hooks/useAuth', () => {
  const value = {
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
// The generic table hook is not under test: only that deleteException does not use its queued remove.
vi.mock('../hooks/useSupabaseTable', () => ({
  useSupabaseTable: () => ({
    rows: [],
    setRows: mocks.setRows,
    loading: false,
    refetch: vi.fn(),
    remove: () => {
      throw new Error('deleteException must not use the queued remove')
    },
  }),
}))

import { useRecurrenceExceptions } from '../hooks/useRecurrenceExceptions'

const exception = (id: string) => ({ id, parent_id: 'p' })

describe('useRecurrenceExceptions deleteException', () => {
  beforeEach(async () => {
    mocks.isGuest = false
    mocks.pushToast.mockReset()
    mocks.setRows.mockReset()
    mocks.deleteCalls = []
    mocks.deleteResult = { error: null }
    await localDb.clearOutbox()
    await localDb.clearAll()
    vi.restoreAllMocks()
  })

  it('deletes online by id, updates state and the local copy, and queues nothing', async () => {
    await localDb.put('recurrence_exceptions', { id: 'x1', user_id: 'u1' })
    const { result } = renderHook(() => useRecurrenceExceptions())
    await result.current.deleteException('x1')

    expect(mocks.deleteCalls).toEqual([{ table: 'recurrence_exceptions', col: 'id', val: 'x1' }])
    const updater = mocks.setRows.mock.calls[0][0] as (rows: unknown[]) => unknown[]
    expect(updater([exception('x1'), exception('x2')])).toEqual([exception('x2')])
    await vi.waitFor(async () => expect(await localDb.getAll('recurrence_exceptions', 'u1')).toEqual([]))
    expect(await localDb.outboxCount('u1')).toBe(0)
  })

  it('toasts and throws when the server refuses, leaving state and the local copy alone', async () => {
    await localDb.put('recurrence_exceptions', { id: 'x1', user_id: 'u1' })
    mocks.deleteResult = { error: new Error('offline') }
    const { result } = renderHook(() => useRecurrenceExceptions())
    await expect(result.current.deleteException('x1')).rejects.toThrow('offline')

    expect(mocks.pushToast).toHaveBeenCalledWith("Couldn't delete that. Check your connection and try again.")
    expect(mocks.setRows).not.toHaveBeenCalled()
    expect(await localDb.getAll('recurrence_exceptions', 'u1')).toHaveLength(1)
    expect(await localDb.outboxCount('u1')).toBe(0)
  })

  it('stays quiet with silent: true but still throws', async () => {
    mocks.deleteResult = { error: new Error('offline') }
    const { result } = renderHook(() => useRecurrenceExceptions())
    await expect(result.current.deleteException('x1', { silent: true })).rejects.toThrow('offline')
    expect(mocks.pushToast).not.toHaveBeenCalled()
  })

  it('only changes state in guest mode', async () => {
    mocks.isGuest = true
    const { result } = renderHook(() => useRecurrenceExceptions())
    await result.current.deleteException('x1')
    expect(mocks.deleteCalls).toEqual([])
    expect(mocks.setRows).toHaveBeenCalledTimes(1)
  })
})
