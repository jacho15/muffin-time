import { useEffect, useRef, useState } from 'react'
import { useRegisterSW } from 'virtual:pwa-register/react'
import { RefreshCw } from 'lucide-react'

export default function UpdatePrompt() {
  // Set when the user clicks Reload in this tab, so only this tab reloads.
  const clickedReload = useRef(false)
  // The new worker took over (or a lazy chunk went missing): reload by hand.
  const [mustReload, setMustReload] = useState(false)
  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onNeedReload() {
      if (clickedReload.current) window.location.reload()
      else setMustReload(true)
    },
  })

  // Old chunks are gone after an update, so a lazy import can fail.
  useEffect(() => {
    const onPreloadError = () => setMustReload(true)
    window.addEventListener('vite:preloadError', onPreloadError)
    return () => window.removeEventListener('vite:preloadError', onPreloadError)
  }, [])

  if (!needRefresh && !mustReload) return null

  const handleReload = () => {
    clickedReload.current = true
    if (mustReload) window.location.reload()
    else updateServiceWorker(true)
  }

  return (
    <div
      className="fixed inset-x-0 bottom-6 z-[200] flex justify-center px-4 pointer-events-none"
      role="status"
      aria-live="polite"
    >
      <div className="pointer-events-auto flex items-center gap-3 max-w-md w-full sm:w-auto rounded-lg border border-stardust/30 bg-void/90 backdrop-blur px-4 py-3 shadow-[0_4px_12px_rgba(0,0,0,0.4)]">
        <RefreshCw size={16} className="text-stardust shrink-0" />
        <p className="text-sm text-star-white/90 flex-1">Update available</p>
        <button
          onClick={handleReload}
          className="text-sm font-medium text-stardust hover:text-star-white transition-colors shrink-0"
        >
          Reload
        </button>
      </div>
    </div>
  )
}
