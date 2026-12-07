import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isAuthError, isAuthRetryableFetchError, type User, type Session } from '@supabase/supabase-js'
import { supabase, AUTH_STORAGE_KEY } from '../lib/supabase'
import { clearTableCache } from '../lib/tableCache'
import { clearAll as clearLocalDb, clearOutbox, clearOutboxExcept, outboxCount } from '../lib/localDb'
import { flushNow } from '../lib/syncEngine'

interface AuthContextType {
  user: User | null
  session: Session | null
  loading: boolean
  isGuest: boolean
  signUp: (email: string, password: string) => Promise<{ error: Error | null }>
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>
  signOut: () => Promise<void>
  continueAsGuest: () => void
}

// Last signed-in user, kept so the app can open offline with a previously valid session.
const CACHED_USER_KEY = 'muffin-time:last-user'

function readCachedUser(): User | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHED_USER_KEY) ?? 'null')
    if (parsed && typeof parsed.id === 'string') return { id: parsed.id, email: parsed.email } as User
  } catch {
    // Unreadable cache counts as no cache.
  }
  return null
}

function writeCachedUser(user: User | null) {
  try {
    if (user) localStorage.setItem(CACHED_USER_KEY, JSON.stringify({ id: user.id, email: user.email }))
    else localStorage.removeItem(CACHED_USER_KEY)
  } catch {
    // Storage unavailable: skip the offline fallback.
  }
}

// How long sign-out waits for unsent writes to go out before asking the user.
const SIGN_OUT_FLUSH_MS = 5000

const changes = (n: number) => `${n} change${n === 1 ? '' : 's'}`

// If getSession is still pending after this long (supabase-js retries a token
// refresh for ~30s when the network is dead), open with the cached user meanwhile.
const SLOW_SESSION_MS = 3000

/** True when getSession failed because the server was unreachable, not because the
 *  session is invalid. A non-retryable auth error means the session really is bad. */
function isUnreachable(error: unknown): boolean {
  return !!error && (!isAuthError(error) || isAuthRetryableFetchError(error))
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

export function AuthProvider({ children }: { children: ReactNode }) {
  // Offline with a known user: supabase-js retries an expired token for ~30s
  // before giving up, so open with the cached user right away instead.
  const [user, setUser] = useState<User | null>(() => (navigator.onLine ? null : readCachedUser()))
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(() => navigator.onLine || !readCachedUser())
  const [isGuest, setIsGuest] = useState(false)

  // Forget the user everywhere: state, cached user, IndexedDB and the in-memory table cache.
  const clearLocalState = useCallback(() => {
    clearTableCache()
    const cleared = clearLocalDb()
    writeCachedUser(null)
    setSession(null)
    setUser(null)
    return cleared
  }, [])

  useEffect(() => {
    // Unsent writes of another user must never be sent as (or shown to) this one.
    let appliedUserId: string | null = null
    const applySession = (session: Session) => {
      if (appliedUserId !== session.user.id) {
        appliedUserId = session.user.id
        void clearOutboxExcept(session.user.id)
      }
      setSession(session)
      setUser(session.user)
      writeCachedUser(session.user)
    }
    // Use the cached user (never a SIGNED_OUT, which clears it first). Returns false if there is none.
    const fallBackToCachedUser = () => {
      const cached = readCachedUser()
      if (cached) setUser(prev => prev ?? cached)
      return !!cached
    }
    const settle = (session: Session | null, error: unknown) => {
      if (session) return applySession(session)
      // Offline, or the server could not be reached: a missing session is not a sign-out.
      if ((!navigator.onLine || isUnreachable(error)) && fallBackToCachedUser()) return
      setSession(null)
      setUser(null)
    }

    const slowTimer = setTimeout(() => {
      if (fallBackToCachedUser()) setLoading(false)
    }, SLOW_SESSION_MS)

    supabase.auth
      .getSession()
      .then(({ data: { session }, error }) => settle(session, error))
      .catch(error => settle(null, error))
      .finally(() => {
        clearTimeout(slowTimer)
        setLoading(false)
      })

    // Only SIGNED_OUT (refresh token revoked, invalid session, sign-out) clears data.
    // A failed refresh while offline emits INITIAL_SESSION with null, not SIGNED_OUT,
    // and getSession above already reports it with the error type, so null is ignored here.
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') void clearLocalState()
      else if (session) applySession(session)
    })

    return () => {
      clearTimeout(slowTimer)
      subscription.unsubscribe()
    }
  }, [clearLocalState])

  const signUp = useCallback(async (email: string, password: string) => {
    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: window.location.origin,
      },
    })
    return { error: error as Error | null }
  }, [])

  const signIn = useCallback(async (email: string, password: string) => {
    clearTableCache()
    void clearLocalDb()
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    return { error: error as Error | null }
  }, [])

  const userId = user?.id
  const runSignOut = useCallback(async () => {
    if (isGuest) {
      void clearLocalState()
      setIsGuest(false)
      return
    }
    // Signing out drops writes that were never sent. Try to send them first, then ask.
    if (userId) {
      let pending = await outboxCount(userId)
      if (pending > 0 && navigator.onLine) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([flushNow(), new Promise<void>(resolve => (timer = setTimeout(resolve, SIGN_OUT_FLUSH_MS)))])
        clearTimeout(timer)
        pending = await outboxCount(userId)
      }
      if (
        pending > 0 &&
        !window.confirm(
          `You have ${changes(pending)} that ${pending === 1 ? "hasn't" : "haven't"} synced and will be lost if you sign out. Sign out anyway?`,
        )
      ) {
        return
      }
    }
    // scope 'local' keeps other devices signed in, but supabase-js still calls the
    // server first. Offline that fails and the session stays in storage, so remove it
    // ourselves: the user always ends up signed out here.
    const { error } = await supabase.auth.signOut({ scope: 'local' })
    if (error) {
      try {
        for (const suffix of ['', '-user', '-code-verifier']) localStorage.removeItem(AUTH_STORAGE_KEY + suffix)
      } catch {
        // Storage unavailable: nothing stored to remove.
      }
    }
    await clearLocalState()
    if (userId) await clearOutbox(userId)
  }, [isGuest, userId, clearLocalState])

  // A second click while the first sign-out waits (up to 5s of syncing, then a confirm) is ignored.
  const signingOut = useRef(false)
  const signOut = useCallback(async () => {
    if (signingOut.current) return
    signingOut.current = true
    try {
      await runSignOut()
    } finally {
      signingOut.current = false
    }
  }, [runSignOut])

  const continueAsGuest = useCallback(() => {
    clearTableCache()
    void clearLocalDb()
    setIsGuest(true)
  }, [])

  const value = useMemo(
    () => ({ user, session, loading, isGuest, signUp, signIn, signOut, continueAsGuest }),
    [user, session, loading, isGuest, signUp, signIn, signOut, continueAsGuest],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used within AuthProvider')
  return context
}
