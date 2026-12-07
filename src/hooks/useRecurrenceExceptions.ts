import { useCallback, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import * as localDb from '../lib/localDb'
import type { RecurrenceException, RecurrenceExceptionInsert } from '../types/database'
import { useSupabaseTable, type MutationOpts } from './useSupabaseTable'
import { useAuth } from './useAuth'
import { useToast } from './useToast'

const MSG_DELETE = "Couldn't delete that. Check your connection and try again."

export function useRecurrenceExceptions() {
  const { isGuest } = useAuth()
  const { pushToast } = useToast()
  const {
    rows: exceptions,
    setRows: setExceptions,
    loading,
    refetch,
  } = useSupabaseTable<RecurrenceException, RecurrenceExceptionInsert>('recurrence_exceptions', 'exception_date')

  const exceptionsRef = useRef(exceptions)
  useEffect(() => {
    exceptionsRef.current = exceptions
  })

  const createException = useCallback(
    async (exc: RecurrenceExceptionInsert) => {
      const gen = localDb.getGeneration()
      const { data, error } = await supabase
        .from('recurrence_exceptions')
        .upsert(exc, { onConflict: 'parent_type,parent_id,exception_date' })
        .select()
        .single()
      if (error) throw error
      if (data) {
        void localDb.put('recurrence_exceptions', data, gen)
        setExceptions(prev => {
          const idx = prev.findIndex(
            e =>
              e.parent_type === data.parent_type &&
              e.parent_id === data.parent_id &&
              e.exception_date === data.exception_date,
          )
          if (idx >= 0) {
            const next = [...prev]
            next[idx] = data
            return next
          }
          return [...prev, data]
        })
      }
      return data
    },
    [setExceptions],
  )

  // Stage 3a: deleting stays an online call, like createException above. Queueing only the
  // delete would let it land after a direct upsert of the same occurrence (uncheck, then
  // re-check) and remove the new row. Stage 3b routes both through the outbox.
  const deleteException = useCallback(
    async (id: string, opts?: MutationOpts) => {
      if (isGuest) {
        setExceptions(prev => prev.filter(e => e.id !== id))
        return
      }
      const gen = localDb.getGeneration()
      const { error } = await supabase.from('recurrence_exceptions').delete().eq('id', id)
      if (error) {
        if (!opts?.silent) pushToast(MSG_DELETE)
        throw error
      }
      setExceptions(prev => prev.filter(e => e.id !== id))
      void localDb.remove('recurrence_exceptions', id, gen)
    },
    [isGuest, pushToast, setExceptions],
  )

  const deleteExceptionsForParent = useCallback(
    async (parentType: string, parentId: string) => {
      const gen = localDb.getGeneration()
      const { error } = await supabase
        .from('recurrence_exceptions')
        .delete()
        .eq('parent_type', parentType)
        .eq('parent_id', parentId)
      if (!error) {
        const stale = exceptionsRef.current.filter(e => e.parent_type === parentType && e.parent_id === parentId)
        for (const e of stale) void localDb.remove('recurrence_exceptions', e.id, gen)
      }
      setExceptions(prev => prev.filter(e => !(e.parent_type === parentType && e.parent_id === parentId)))
    },
    [setExceptions],
  )

  return {
    exceptions,
    loading,
    createException,
    deleteException,
    deleteExceptionsForParent,
    refetch,
  }
}
