import { useCallback, useEffect, useRef } from 'react'
import type { RecurrenceException, RecurrenceExceptionInsert } from '../types/database'
import { useSupabaseTable, type MutationOpts } from './useSupabaseTable'

// An occurrence has at most one exception: this is the server's unique key for it.
const EXCEPTION_KEY = 'parent_type,parent_id,exception_date'

export function useRecurrenceExceptions() {
  const {
    rows: exceptions,
    loading,
    refetch,
    upsert,
    remove,
    removeWhere,
  } = useSupabaseTable<RecurrenceException, RecurrenceExceptionInsert>('recurrence_exceptions', 'exception_date')

  // The table hook's writers change every render; the callbacks below stay stable and call the latest ones.
  const writersRef = useRef({ upsert, remove, removeWhere })
  useEffect(() => {
    writersRef.current = { upsert, remove, removeWhere }
  })

  // Local-first. An existing row for the same occurrence keeps its id, so the queued
  // upsert lands on it. After an uncheck (a queued delete) and a re-check the new row has a
  // new id and is queued after the delete, so the server ends with the new row.
  const createException = useCallback(
    (exc: RecurrenceExceptionInsert) => writersRef.current.upsert(exc, EXCEPTION_KEY),
    [],
  )

  const deleteException = useCallback((id: string, opts?: MutationOpts) => writersRef.current.remove(id, opts), [])

  // Deletes by parent on the server, so rows this device never loaded (past the row limit, made on
  // another device) go too. Rows known locally disappear at once.
  const deleteExceptionsForParent = useCallback(
    (parentType: string, parentId: string) =>
      writersRef.current.removeWhere({ parent_type: parentType, parent_id: parentId }),
    [],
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
