import { useCallback, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import * as localDb from '../lib/localDb'
import type { RecurrenceException, RecurrenceExceptionInsert } from '../types/database'
import { useSupabaseTable } from './useSupabaseTable'

export function useRecurrenceExceptions() {
  const {
    rows: exceptions,
    setRows: setExceptions,
    loading,
    refetch,
    remove,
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
    deleteException: remove,
    deleteExceptionsForParent,
    refetch,
  }
}
