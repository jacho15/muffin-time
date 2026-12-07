import { useEffect, useState, useSyncExternalStore } from 'react'
import { getStatus, startSync, stopSync, subscribe } from '../lib/syncEngine'
import { useAuth } from './useAuth'

/** Runs the sync engine for the signed-in user. Mount once, inside the auth provider.
 *  Guest mode never syncs. */
export function useSyncEngine() {
  const { user, isGuest } = useAuth()
  const userId = user?.id
  useEffect(() => {
    if (!userId || isGuest) return
    startSync(userId)
    return stopSync
  }, [userId, isGuest])
}

/** Unsent writes, whether a send is running, whether the browser is online, whether the
 *  writes wait for a session, and whether sending is stuck (it keeps failing and writes are
 *  still waiting). A lost connection or a missing session is not stuck. */
export function useSyncStatus() {
  const { pending, syncing, stuck, waitingForSignIn } = useSyncExternalStore(subscribe, getStatus)
  const [online, setOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  return { pending, syncing, online, waitingForSignIn, stuck: stuck && pending > 0 }
}
