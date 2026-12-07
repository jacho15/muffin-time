import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { supabase } from '../lib/supabase'
import * as localDb from '../lib/localDb'
import { isSignedInAs } from '../lib/session'
import { useAuth } from './useAuth'
import { useToast } from './useToast'
import type { UserSettings } from '../types/database'

const MSG_SETTINGS = "Couldn't save your settings. Check your connection and try again."

export type TimerMode = 'stopwatch' | 'pomodoro' | 'pacing'

export interface PomodoroSettings {
  focusMinutes: number
  shortBreakMinutes: number
  longBreakMinutes: number
  cycles: number
}

const DEFAULTS: PomodoroSettings & { timerMode: TimerMode } = {
  timerMode: 'stopwatch',
  focusMinutes: 25,
  shortBreakMinutes: 5,
  longBreakMinutes: 15,
  cycles: 4,
}

const DEFAULT_SETTINGS: UserSettings = {
  id: '',
  user_id: '',
  timer_mode: DEFAULTS.timerMode,
  pomodoro_focus_minutes: DEFAULTS.focusMinutes,
  pomodoro_short_break_minutes: DEFAULTS.shortBreakMinutes,
  pomodoro_long_break_minutes: DEFAULTS.longBreakMinutes,
  pomodoro_cycles: DEFAULTS.cycles,
  period_tracker_enabled: false,
  gym_routine_enabled: false,
  cycle_last_notified_phase: null,
  cycle_last_notified_on: null,
  budget_monthly: null,
  gym_routine: null,
  created_at: '',
}

type SettingsPartial = Partial<{
  timer_mode: string
  pomodoro_focus_minutes: number
  pomodoro_short_break_minutes: number
  pomodoro_long_break_minutes: number
  pomodoro_cycles: number
  period_tracker_enabled: boolean
  gym_routine_enabled: boolean
  budget_monthly: number | null
  gym_routine: string[]
}>

export function useUserSettings() {
  const { user } = useAuth()
  const userId = user?.id
  const { pushToast } = useToast()
  const [settings, setSettings] = useState<UserSettings>(DEFAULT_SETTINGS)
  const [loading, setLoading] = useState(true)
  // Queue changes made before the DB row is known so they can be persisted
  const pendingChanges = useRef<SettingsPartial>({})
  const settingsRef = useRef(settings)
  useEffect(() => {
    settingsRef.current = settings
  })

  useEffect(() => {
    let cancelled = false
    let running = false
    async function load() {
      if (!userId || running) {
        setLoading(false)
        return
      }
      running = true
      try {
        await loadOnce(userId)
      } finally {
        running = false
      }
    }
    async function loadOnce(userId: string) {
      // Writes from a load that outlives a sign-out must not reach IndexedDB.
      const gen = localDb.getGeneration()

      // Show the cached row right away; it also keeps settings usable offline.
      const [local] = await localDb.getAll<UserSettings>('user_settings', userId)
      if (cancelled) return
      if (local) {
        setSettings(local)
        setLoading(false)
      }
      if (!navigator.onLine) {
        setLoading(false)
        return
      }

      // No session for this user means the request goes out as anon: RLS would return
      // no row, and we would insert a new default one. Keep the local row instead.
      if (!(await isSignedInAs(userId))) {
        if (!cancelled) setLoading(false)
        return
      }

      const { data, error } = await supabase.from('user_settings').select().eq('user_id', userId).maybeSingle()
      if (error) {
        // Keep the cached row (or defaults) instead of trying to insert a new one.
        if (!cancelled) setLoading(false)
        return
      }

      if (!data) {
        // No row yet -- insert defaults merged with any pending changes
        const pending = pendingChanges.current
        const insertPayload = {
          user_id: userId,
          timer_mode: (pending.timer_mode as string) ?? DEFAULTS.timerMode,
          pomodoro_focus_minutes: pending.pomodoro_focus_minutes ?? DEFAULTS.focusMinutes,
          pomodoro_short_break_minutes: pending.pomodoro_short_break_minutes ?? DEFAULTS.shortBreakMinutes,
          pomodoro_long_break_minutes: pending.pomodoro_long_break_minutes ?? DEFAULTS.longBreakMinutes,
          pomodoro_cycles: pending.pomodoro_cycles ?? DEFAULTS.cycles,
          ...pending,
        }
        const { data: inserted } = await supabase.from('user_settings').insert(insertPayload).select().maybeSingle()
        if (inserted && !cancelled) void localDb.put('user_settings', inserted, gen)
        if (!cancelled && inserted) setSettings(inserted)
        pendingChanges.current = {}
      } else if (!cancelled) {
        const pending = pendingChanges.current
        const hasPending = Object.keys(pending).length > 0
        pendingChanges.current = {}
        // Merge any changes the user made while the DB was loading
        const merged = hasPending ? { ...data, ...pending } : data
        setSettings(merged)
        if (hasPending) {
          // Must be awaited: postgrest builders only send the request when awaited.
          const { error: flushError } = await supabase.from('user_settings').update(pending).eq('id', data.id)
          if (flushError) pushToast(MSG_SETTINGS)
          if (!flushError) void localDb.put('user_settings', merged, gen)
          else void localDb.put('user_settings', data, gen)
        } else {
          void localDb.put('user_settings', merged, gen)
        }
      }
      if (!cancelled) setLoading(false)
    }
    load()
    // Offline with no stored row, changes are queued in pendingChanges. When the
    // connection returns, load again so the row is found or created and they are flushed.
    const handleOnline = () => {
      if (!settingsRef.current.id) void load()
    }
    window.addEventListener('online', handleOnline)
    return () => {
      cancelled = true
      window.removeEventListener('online', handleOnline)
    }
  }, [userId, pushToast])

  const settingsId = settings.id || null

  const updateSettings = useCallback(
    async (partial: SettingsPartial) => {
      // Optimistic update — always works since settings is never null
      setSettings(prev => ({ ...prev, ...partial }))

      if (settingsId) {
        const gen = localDb.getGeneration()
        const { error } = await supabase.from('user_settings').update(partial).eq('id', settingsId)
        if (error) pushToast(MSG_SETTINGS)
        else void localDb.put('user_settings', { ...settingsRef.current, ...partial }, gen)
      } else {
        // DB row not loaded yet — queue for persistence
        Object.assign(pendingChanges.current, partial)
      }
    },
    [settingsId, pushToast],
  )

  const timerMode: TimerMode = (settings.timer_mode as TimerMode) || DEFAULTS.timerMode
  const pomodoroSettings: PomodoroSettings = useMemo(
    () => ({
      focusMinutes: settings.pomodoro_focus_minutes ?? DEFAULTS.focusMinutes,
      shortBreakMinutes: settings.pomodoro_short_break_minutes ?? DEFAULTS.shortBreakMinutes,
      longBreakMinutes: settings.pomodoro_long_break_minutes ?? DEFAULTS.longBreakMinutes,
      cycles: settings.pomodoro_cycles ?? DEFAULTS.cycles,
    }),
    [
      settings.pomodoro_focus_minutes,
      settings.pomodoro_short_break_minutes,
      settings.pomodoro_long_break_minutes,
      settings.pomodoro_cycles,
    ],
  )

  return { settings, loading, timerMode, pomodoroSettings, updateSettings }
}
