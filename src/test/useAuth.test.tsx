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
}))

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
})
