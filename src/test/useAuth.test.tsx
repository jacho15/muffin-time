import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { AuthApiError, AuthRetryableFetchError, type Session } from '@supabase/supabase-js'
import * as localDb from '../lib/localDb'

type AuthCallback = (event: string, session: Session | null) => void
type SessionResult = { data: { session: Session | null }; error: unknown }

const mocks = vi.hoisted(() => ({
  getSession: undefined as unknown as () => Promise<SessionResult>,
  signOut: undefined as unknown as () => Promise<{ error: unknown }>,
  signOutArgs: [] as unknown[],
  callback: null as AuthCallback | null,
  flushNow: undefined as unknown as () => Promise<void>,
}))

vi.mock('../lib/syncEngine', () => ({ flushNow: () => mocks.flushNow() }))

vi.mock('../lib/supabase', () => ({
  AUTH_STORAGE_KEY: 'sb-test-auth-token',
  supabase: {
    auth: {
      getSession: () => mocks.getSession(),
      signOut: (options: unknown) => {
        mocks.signOutArgs.push(options)
        return mocks.signOut()
      },
      onAuthStateChange: (cb: AuthCallback) => {
        mocks.callback = cb
        return { data: { subscription: { unsubscribe: () => {} } } }
      },
    },
  },
}))

import { AuthProvider, useAuth } from '../hooks/useAuth'

const CACHE_KEY = 'muffin-time:last-user'
const cachedUser = { id: 'u1', email: 'a@b.c' }
const sessionFor = (id: string) => ({ user: { id, email: 'x@y.z' } }) as unknown as Session
const retryable = () => new AuthRetryableFetchError('network down', 0)
const invalid = () => new AuthApiError('refresh token not found', 400, 'refresh_token_not_found')

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
}
function seedCache() {
  localStorage.setItem(CACHE_KEY, JSON.stringify(cachedUser))
}
const renderAuth = () => renderHook(() => useAuth(), { wrapper: AuthProvider })
const never = () => new Promise<SessionResult>(() => {})

describe('useAuth offline fallback', () => {
  beforeEach(async () => {
    localStorage.clear()
    mocks.callback = null
    mocks.signOutArgs = []
    mocks.getSession = () => Promise.resolve({ data: { session: null }, error: null })
    mocks.signOut = () => Promise.resolve({ error: null })
    mocks.flushNow = vi.fn(() => Promise.resolve())
    setOnline(true)
    await localDb.clearAll()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('opens offline with the cached user at once and keeps it when the refresh fails', async () => {
    setOnline(false)
    seedCache()
    mocks.getSession = () => Promise.resolve({ data: { session: null }, error: retryable() })
    const { result } = renderAuth()
    expect(result.current.loading).toBe(false)
    expect(result.current.user?.id).toBe('u1')
    await act(async () => {})
    expect(result.current.user?.id).toBe('u1')
    expect(localStorage.getItem(CACHE_KEY)).not.toBeNull()
  })

  it('keeps the cached user offline when the null-session INITIAL_SESSION event arrives', async () => {
    setOnline(false)
    seedCache()
    mocks.getSession = () => Promise.resolve({ data: { session: null }, error: null })
    const { result } = renderAuth()
    await act(async () => {
      mocks.callback?.('INITIAL_SESSION', null)
    })
    expect(result.current.user?.id).toBe('u1')
  })

  it('does not use the cached user online when there is no session', async () => {
    seedCache()
    const { result } = renderAuth()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBeNull()
  })

  it('uses the real session online and refreshes the cached user', async () => {
    seedCache()
    mocks.getSession = () => Promise.resolve({ data: { session: sessionFor('u2') }, error: null })
    const { result } = renderAuth()
    await waitFor(() => expect(result.current.user?.id).toBe('u2'))
    expect(JSON.parse(localStorage.getItem(CACHE_KEY)!).id).toBe('u2')
  })

  it('falls back to the cached user when getSession fails with a retryable error while online (lie-fi)', async () => {
    seedCache()
    mocks.getSession = () => Promise.resolve({ data: { session: null }, error: retryable() })
    const { result } = renderAuth()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user?.id).toBe('u1')
  })

  it('falls back to the cached user when getSession throws a network exception', async () => {
    seedCache()
    mocks.getSession = () => Promise.reject(new TypeError('Failed to fetch'))
    const { result } = renderAuth()
    await waitFor(() => expect(result.current.user?.id).toBe('u1'))
  })

  it('does not fall back for a non-retryable auth error', async () => {
    seedCache()
    mocks.getSession = () => Promise.resolve({ data: { session: null }, error: invalid() })
    const { result } = renderAuth()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBeNull()
  })

  it('does not fall back on a retryable error when nothing is cached', async () => {
    mocks.getSession = () => Promise.resolve({ data: { session: null }, error: retryable() })
    const { result } = renderAuth()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.user).toBeNull()
  })

  it('starts with the cached user after 3 seconds if getSession is still pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    seedCache()
    mocks.getSession = never
    const { result } = renderAuth()
    expect(result.current.loading).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2999)
    })
    expect(result.current.loading).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.user?.id).toBe('u1')
  })

  it('does not wait for the timer when nothing is cached', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mocks.getSession = never
    const { result } = renderAuth()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(result.current.loading).toBe(true)
    expect(result.current.user).toBeNull()
  })

  it.each([true, false])('clears the cached user and the local database on SIGNED_OUT (online: %s)', async online => {
    seedCache()
    await localDb.put('todos', { id: 'a', user_id: 'u1' })
    setOnline(online)
    const { result } = renderAuth()
    await act(async () => {})
    await act(async () => {
      mocks.callback?.('SIGNED_OUT', null)
    })
    await waitFor(async () => expect(await localDb.getAll('todos', 'u1')).toEqual([]))
    expect(localStorage.getItem(CACHE_KEY)).toBeNull()
    expect(result.current.user).toBeNull()
  })

  it('signOut uses the local scope and clears state, cached user and database', async () => {
    seedCache()
    await localDb.put('todos', { id: 'a', user_id: 'u1' })
    mocks.getSession = () => Promise.resolve({ data: { session: sessionFor('u1') }, error: null })
    const { result } = renderAuth()
    await waitFor(() => expect(result.current.user?.id).toBe('u1'))

    await act(async () => {
      await result.current.signOut()
    })

    expect(mocks.signOutArgs).toEqual([{ scope: 'local' }])
    expect(result.current.user).toBeNull()
    expect(localStorage.getItem(CACHE_KEY)).toBeNull()
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
  })

  it('signOut still ends signed out locally when the server call fails (offline)', async () => {
    seedCache()
    localStorage.setItem('sb-test-auth-token', '{"access_token":"x"}')
    await localDb.put('todos', { id: 'a', user_id: 'u1' })
    setOnline(false)
    mocks.signOut = () => Promise.resolve({ error: retryable() })
    const { result } = renderAuth()
    expect(result.current.user?.id).toBe('u1')

    await act(async () => {
      await result.current.signOut()
    })

    expect(result.current.user).toBeNull()
    expect(localStorage.getItem(CACHE_KEY)).toBeNull()
    expect(localStorage.getItem('sb-test-auth-token')).toBeNull()
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
  })

  describe('unsent writes', () => {
    const queue = (userId: string, n: number): Promise<void> =>
      localDb
        .outboxApply(userId, () => ({
          add: {
            user_id: userId,
            table: 'todos',
            op: 'insert',
            row_id: `t${Math.random()}`,
            payload: {},
            created_at: new Date().toISOString(),
            attempts: 0,
          },
        }))
        .then(() => (n > 1 ? queue(userId, n - 1) : undefined))

    async function renderSignedIn(userId = 'u1') {
      mocks.getSession = () => Promise.resolve({ data: { session: sessionFor(userId) }, error: null })
      const hook = renderAuth()
      await waitFor(() => expect(hook.result.current.user?.id).toBe(userId))
      return hook
    }
    const signOut = (hook: ReturnType<typeof renderAuth>) =>
      act(async () => {
        await hook.result.current.signOut()
      })

    let confirm: ReturnType<typeof vi.spyOn>
    beforeEach(async () => {
      await localDb.clearOutbox()
      confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    })

    it('signs out without asking or flushing when nothing is waiting', async () => {
      const hook = await renderSignedIn()
      await signOut(hook)
      expect(confirm).not.toHaveBeenCalled()
      expect(mocks.flushNow).not.toHaveBeenCalled()
      expect(hook.result.current.user).toBeNull()
    })

    it('flushes first when online and signs out without asking if everything was sent', async () => {
      const hook = await renderSignedIn()
      await queue('u1', 2)
      mocks.flushNow = vi.fn(async () => localDb.clearOutbox('u1'))
      await signOut(hook)
      expect(mocks.flushNow).toHaveBeenCalledTimes(1)
      expect(confirm).not.toHaveBeenCalled()
      expect(hook.result.current.user).toBeNull()
    })

    it('asks when writes remain, and cancel keeps the session, the data and the outbox', async () => {
      const hook = await renderSignedIn()
      await localDb.put('todos', { id: 'a', user_id: 'u1' })
      await queue('u1', 3)
      confirm.mockReturnValue(false)
      await signOut(hook)
      expect(confirm).toHaveBeenCalledWith(
        "You have 3 changes that haven't synced and will be lost if you sign out. Sign out anyway?",
      )
      expect(mocks.signOutArgs).toEqual([])
      expect(hook.result.current.user?.id).toBe('u1')
      expect(await localDb.outboxCount('u1')).toBe(3)
      expect(await localDb.getAll('todos', 'u1')).toHaveLength(1)
    })

    it('confirm signs out and drops the unsent writes of this user', async () => {
      const hook = await renderSignedIn()
      await queue('u1', 2)
      await signOut(hook)
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(mocks.signOutArgs).toEqual([{ scope: 'local' }])
      expect(hook.result.current.user).toBeNull()
      expect(await localDb.outboxCount('u1')).toBe(0)
    })

    it('does not try to flush while offline, and still asks', async () => {
      const hook = await renderSignedIn()
      await queue('u1', 1)
      setOnline(false)
      await signOut(hook)
      expect(mocks.flushNow).not.toHaveBeenCalled()
      expect(confirm).toHaveBeenCalledWith(
        "You have 1 change that hasn't synced and will be lost if you sign out. Sign out anyway?",
      )
    })

    it('ignores a second sign-out while the first is still running', async () => {
      const hook = await renderSignedIn()
      await queue('u1', 1)
      let release!: () => void
      mocks.flushNow = vi.fn(() => new Promise<void>(resolve => (release = resolve)))
      let first!: Promise<void>
      let second!: Promise<void>
      await act(async () => {
        first = hook.result.current.signOut()
        second = hook.result.current.signOut()
        await second
        await waitFor(() => expect(mocks.flushNow).toHaveBeenCalled())
        release()
        await first
      })
      expect(mocks.flushNow).toHaveBeenCalledTimes(1)
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(mocks.signOutArgs).toEqual([{ scope: 'local' }])
    })

    it('stops waiting for the flush after 5 seconds and asks', async () => {
      const hook = await renderSignedIn()
      await queue('u1', 2)
      mocks.flushNow = vi.fn(() => new Promise<void>(() => {}))
      // Run the 5 second wait at once, leave every other timer alone.
      const waits: unknown[] = []
      const realSetTimeout = globalThis.setTimeout
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms === 5000) {
          waits.push(ms)
          return realSetTimeout(fn, 0)
        }
        return realSetTimeout(fn, ms, ...args)
      }) as typeof setTimeout)
      await signOut(hook)
      expect(waits).toEqual([5000])
      expect(mocks.flushNow).toHaveBeenCalledTimes(1)
      expect(confirm).toHaveBeenCalledTimes(1)
    })

    it('signing in as a different user drops the unsent writes of the other user', async () => {
      await queue('u1', 2)
      await queue('u2', 1)
      await renderSignedIn('u2')
      await waitFor(async () => expect(await localDb.outboxCount('u1')).toBe(0))
      expect(await localDb.outboxCount('u2')).toBe(1)
    })

    it('signing in as the same user keeps their unsent writes', async () => {
      await queue('u1', 2)
      await renderSignedIn('u1')
      await act(async () => {})
      expect(await localDb.outboxCount('u1')).toBe(2)
    })
  })
})
