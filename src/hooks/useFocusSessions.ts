import { useEffect } from 'react'
import type { FocusSession, FocusSessionInsert } from '../types/database'
import { useSupabaseTable, type MutationOpts } from './useSupabaseTable'
import { useAuth } from './useAuth'
import { useToast } from './useToast'

const SESSIONS_UPDATED_EVENT = 'focus-sessions-updated'

const MSG_DELETE = "Couldn't delete that. Check your connection and try again."

export function useFocusSessions() {
  const { isGuest } = useAuth()
  const { pushToast } = useToast()
  const {
    rows: sessions,
    setRows: setSessions,
    loading,
    refetch,
    create,
    update,
    remove,
  } = useSupabaseTable<FocusSession, FocusSessionInsert>('focus_sessions', 'start_time', false)

  useEffect(() => {
    const handler = () => {
      refetch()
    }
    window.addEventListener(SESSIONS_UPDATED_EVENT, handler)
    return () => window.removeEventListener(SESSIONS_UPDATED_EVENT, handler)
  }, [refetch])

  const notifyUpdated = () => {
    window.dispatchEvent(new Event(SESSIONS_UPDATED_EVENT))
  }

  const sortByStartDesc = (items: FocusSession[]) =>
    [...items].sort((a, b) => new Date(b.start_time).getTime() - new Date(a.start_time).getTime())

  const createManualSession = async (
    subjectId: string,
    startTime: string,
    durationSeconds: number,
    subsectionId: string | null = null,
  ) => {
    if (isGuest) {
      const endTime = new Date(new Date(startTime).getTime() + durationSeconds * 1000).toISOString()
      const newSession: FocusSession = {
        id: crypto.randomUUID(),
        user_id: '',
        subject_id: subjectId,
        subsection_id: subsectionId,
        start_time: startTime,
        end_time: endTime,
        duration_seconds: durationSeconds,
        created_at: new Date().toISOString(),
      }
      setSessions(prev => sortByStartDesc([newSession, ...prev]))
      notifyUpdated()
      return newSession
    }

    // Saved locally and queued: no waiting for the network.
    const endTime = new Date(new Date(startTime).getTime() + durationSeconds * 1000).toISOString()
    try {
      const row = await create({
        subject_id: subjectId,
        subsection_id: subsectionId,
        start_time: startTime,
        end_time: endTime,
        duration_seconds: durationSeconds,
      })
      setSessions(prev => sortByStartDesc(prev))
      return row
    } finally {
      notifyUpdated()
    }
  }

  const startSession = async (subjectId: string, subsectionId: string | null = null) => {
    if (isGuest) {
      const newSession: FocusSession = {
        id: crypto.randomUUID(),
        user_id: '',
        subject_id: subjectId,
        subsection_id: subsectionId,
        start_time: new Date().toISOString(),
        end_time: null,
        duration_seconds: null,
        created_at: new Date().toISOString(),
      }
      setSessions(prev => sortByStartDesc([newSession, ...prev]))
      notifyUpdated()
      return newSession
    }

    try {
      const row = await create({
        subject_id: subjectId,
        subsection_id: subsectionId,
        start_time: new Date().toISOString(),
      })
      setSessions(prev => sortByStartDesc(prev))
      return row
    } finally {
      notifyUpdated()
    }
  }

  const endSession = async (id: string, durationSeconds: number) => {
    if (isGuest) {
      const updated: Partial<FocusSession> = {
        end_time: new Date().toISOString(),
        duration_seconds: durationSeconds,
      }
      setSessions(prev => prev.map(s => (s.id === id ? { ...s, ...updated } : s)))
      notifyUpdated()
      return sessions.find(s => s.id === id) ?? null
    }

    try {
      return await update(id, { end_time: new Date().toISOString(), duration_seconds: durationSeconds })
    } finally {
      notifyUpdated()
    }
  }

  const updateSession = async (id: string, updates: Partial<FocusSession>, opts?: MutationOpts) => {
    if (isGuest) {
      setSessions(prev => prev.map(s => (s.id === id ? { ...s, ...updates } : s)))
      notifyUpdated()
      return sessions.find(s => s.id === id) ?? null
    }

    try {
      return await update(id, updates, opts)
    } finally {
      notifyUpdated()
    }
  }

  const deleteSession = async (id: string) => {
    try {
      await remove(id, { silent: true })
    } catch {
      // The local database could not store it: the table hook put the row back.
      pushToast(MSG_DELETE)
    }
    notifyUpdated()
  }

  return {
    sessions,
    loading,
    startSession,
    endSession,
    updateSession,
    deleteSession,
    createManualSession,
    refetch,
  }
}
