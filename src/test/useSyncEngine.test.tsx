import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  isGuest: false,
  startSync: vi.fn(),
  stopSync: vi.fn(),
}))

vi.mock('../lib/syncEngine', () => ({
  startSync: mocks.startSync,
  stopSync: mocks.stopSync,
  getStatus: () => ({ pending: 0, syncing: false, lastError: null, stuck: false, waitingForSignIn: false }),
  subscribe: () => () => {},
}))
vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({ user: mocks.user, isGuest: mocks.isGuest }),
}))

import { useSyncEngine } from '../hooks/useSyncEngine'

/** What the engine is doing after the recorded start/stop calls: the user it runs for, or null. */
function activeUser() {
  const events = [
    ...mocks.startSync.mock.invocationCallOrder.map((order, i) => ({ order, user: mocks.startSync.mock.calls[i][0] })),
    ...mocks.stopSync.mock.invocationCallOrder.map(order => ({ order, user: null })),
  ].sort((a, b) => a.order - b.order)
  return events.length ? events[events.length - 1].user : null
}

describe('useSyncEngine', () => {
  beforeEach(() => {
    mocks.user = { id: 'u1' }
    mocks.isGuest = false
    mocks.startSync.mockReset()
    mocks.stopSync.mockReset()
  })

  it('starts for the signed-in user and stops on unmount', () => {
    const { unmount } = renderHook(() => useSyncEngine())
    expect(mocks.startSync).toHaveBeenCalledExactlyOnceWith('u1')
    expect(mocks.stopSync).not.toHaveBeenCalled()
    unmount()
    expect(mocks.stopSync).toHaveBeenCalledTimes(1)
    expect(activeUser()).toBeNull()
  })

  it('never starts for a guest or when signed out', () => {
    mocks.isGuest = true
    mocks.user = null
    const { rerender } = renderHook(() => useSyncEngine())
    mocks.isGuest = false
    rerender()
    expect(mocks.startSync).not.toHaveBeenCalled()
    mocks.isGuest = true
    mocks.user = { id: 'u1' }
    rerender()
    expect(mocks.startSync).not.toHaveBeenCalled()
  })

  it('ends up running for the user after a start, stop, start replay (StrictMode double mount)', () => {
    // React's StrictMode replays the effect as mount, cleanup, mount. The replay does not
    // run under the test renderer, so do the same sequence by hand.
    renderHook(() => useSyncEngine()).unmount()
    renderHook(() => useSyncEngine())
    expect(mocks.startSync.mock.calls).toEqual([['u1'], ['u1']])
    expect(mocks.stopSync).toHaveBeenCalledTimes(1)
    expect(activeUser()).toBe('u1')
  })

  it('stops the old user and starts the new one on a user switch', () => {
    const { rerender } = renderHook(() => useSyncEngine())
    mocks.user = { id: 'u2' }
    rerender()
    expect(mocks.startSync.mock.calls).toEqual([['u1'], ['u2']])
    expect(mocks.stopSync).toHaveBeenCalledTimes(1)
    expect(mocks.stopSync.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.startSync.mock.invocationCallOrder[0])
    expect(mocks.stopSync.mock.invocationCallOrder[0]).toBeLessThan(mocks.startSync.mock.invocationCallOrder[1])
    expect(activeUser()).toBe('u2')
  })

  it('stops when the user signs out', () => {
    const { rerender } = renderHook(() => useSyncEngine())
    mocks.user = null
    rerender()
    expect(mocks.stopSync).toHaveBeenCalledTimes(1)
    expect(activeUser()).toBeNull()
  })
})
