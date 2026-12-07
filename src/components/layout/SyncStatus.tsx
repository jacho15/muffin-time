import type { ReactNode } from 'react'
import { CloudOff, RefreshCw, TriangleAlert } from 'lucide-react'
import { useAuth } from '../../hooks/useAuth'
import { useSyncStatus } from '../../hooks/useSyncEngine'
import { flushNow } from '../../lib/syncEngine'

const changes = (n: number) => `${n} change${n === 1 ? '' : 's'}`

/** A small pill that says when changes are waiting to reach the server. Hidden when
 *  online with nothing waiting. The live region stays mounted so screen readers hear changes;
 *  it holds text only, the Retry button sits beside it. */
export default function SyncStatus() {
  const { isGuest } = useAuth()
  const { pending, syncing, online, waitingForSignIn, stuck } = useSyncStatus()

  let pill: ReactNode = null
  let retry = false
  if (!isGuest) {
    const waiting = pending > 0 ? ` · ${changes(pending)} waiting` : ''
    if (!online) {
      pill = (
        <>
          <CloudOff size={14} className="text-stardust shrink-0" aria-hidden="true" />
          <span>{`Offline${waiting}`}</span>
        </>
      )
    } else if (pending > 0 && waitingForSignIn) {
      pill = (
        <>
          <CloudOff size={14} className="text-stardust shrink-0" aria-hidden="true" />
          <span>{`Waiting to sign in…${waiting}`}</span>
        </>
      )
    } else if (stuck) {
      retry = true
      pill = (
        <>
          <TriangleAlert size={14} className="text-nova-pink shrink-0" aria-hidden="true" />
          <span>{`Sync problem${waiting}`}</span>
        </>
      )
    } else if (pending > 0) {
      pill = (
        <>
          <RefreshCw size={14} className="text-stardust shrink-0 motion-safe:animate-spin" aria-hidden="true" />
          <span>{`Syncing ${changes(pending)}…`}</span>
        </>
      )
    }
  }

  return (
    <div className="fixed left-3 bottom-[4.75rem] md:left-[4.75rem] md:bottom-4 z-30 max-w-[calc(100vw-1.5rem)] pointer-events-none">
      <div
        className={
          pill
            ? `flex items-center gap-2 rounded-lg border bg-void/90 backdrop-blur px-3 py-1.5 text-xs text-star-white/80 ${
                retry ? 'border-nova-pink/40' : 'border-glass-border'
              }`
            : undefined
        }
      >
        <div role="status" aria-live="polite" className={pill ? 'flex items-center gap-2' : undefined}>
          {pill}
        </div>
        {retry && (
          <button
            type="button"
            onClick={() => void flushNow()}
            disabled={syncing}
            className="pointer-events-auto font-medium text-stardust hover:text-star-white disabled:opacity-50 transition-colors bg-transparent border-none cursor-pointer p-0 text-xs"
          >
            Retry
          </button>
        )}
      </div>
    </div>
  )
}
