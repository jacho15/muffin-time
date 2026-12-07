import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { queryCache, inflightQueries } from '../lib/tableCache'
import * as localDb from '../lib/localDb'
import { isSignedInAs } from '../lib/session'
import { useAuth } from './useAuth'
import { useToast } from './useToast'

/** Pass `silent: true` when the caller surfaces the error itself (e.g. an inline
 *  form message), so the shared toast doesn't also fire and the error re-throws. */
export type MutationOpts = { silent?: boolean }

const MSG_SAVE = "Couldn't save your changes. Check your connection and try again."
const MSG_DELETE = "Couldn't delete that. Check your connection and try again."
const MSG_LOAD = "Couldn't load your latest data. Check your connection."

/** Orders local rows like the server query (PostgREST): nulls last when ascending,
 *  nulls first when descending, stable for ties. */
function sortRows<Row>(rows: Row[], orderBy: string, ascending: boolean): Row[] {
  const dir = ascending ? 1 : -1
  return [...rows].sort((a, b) => {
    const av = (a as Record<string, unknown>)[orderBy] as string | number | boolean | null | undefined
    const bv = (b as Record<string, unknown>)[orderBy] as string | number | boolean | null | undefined
    const aNull = av === null || av === undefined
    const bNull = bv === null || bv === undefined
    if (aNull || bNull) return aNull === bNull ? 0 : (aNull ? 1 : -1) * dir
    return av < bv ? -dir : av > bv ? dir : 0
  })
}

export function useSupabaseTable<Row extends { id: string }, Insert = Partial<Row>>(
  table: string,
  orderBy: string,
  ascending = true,
) {
  const { user, isGuest } = useAuth()
  const { pushToast } = useToast()
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const rowsRef = useRef<Row[]>(rows)
  rowsRef.current = rows
  const queryKey = `${table}:${orderBy}:${ascending ? 'asc' : 'desc'}`

  // Write the shared cache synchronously (not inside a deferred setState updater):
  // other instances of the same table refetch from the cache right after a
  // mutation, and would otherwise read, and later write back, a stale list.
  const setRowsAndCache = useCallback(
    (updater: Row[] | ((prev: Row[]) => Row[])) => {
      const prev = (queryCache.get(queryKey) as Row[] | undefined) ?? rowsRef.current
      const nextRows = typeof updater === 'function' ? (updater as (prevRows: Row[]) => Row[])(prev) : updater
      queryCache.set(queryKey, nextRows as unknown[])
      setRows(nextRows)
    },
    [queryKey],
  )

  const refetch = useCallback(
    async (force = false) => {
      if (isGuest) {
        const cached = (queryCache.get(queryKey) ?? []) as Row[]
        if (cached !== rowsRef.current) setRows(cached)
        setLoading(prev => (prev ? false : prev))
        return
      }

      if (!user) {
        setLoading(prev => (prev ? false : prev))
        return
      }

      if (!force) {
        const cachedRows = queryCache.get(queryKey)
        if (cachedRows) {
          const cached = cachedRows as Row[]
          if (cached !== rowsRef.current) setRows(cached)
          setLoading(prev => (prev ? false : prev))
          return
        }
      }

      if (!force) {
        // First load: show the local copy right away, then refresh from the network.
        const local = sortRows(await localDb.getAll<Row>(table, user.id), orderBy, ascending)
        const cachedRows = queryCache.get(queryKey)
        if (cachedRows) {
          setRows(cachedRows as Row[])
          setLoading(false)
          return
        }
        if (local.length > 0) {
          rowsRef.current = local
          setRows(local)
          setLoading(false)
        }
      }

      if (!navigator.onLine) {
        // Offline: keep what we have, no fetch and no error toast.
        setLoading(false)
        return
      }

      const inflight = inflightQueries.get(queryKey)
      if (inflight) {
        const sharedRows = await inflight
        setRows(sharedRows as Row[])
        setLoading(false)
        return
      }

      // Rows fetched before a sign-out must not reach IndexedDB or the shared cache.
      const gen = localDb.getGeneration()
      let cacheable = true
      const fetchPromise = (async () => {
        // Without a session for this user the request goes out as anon and RLS returns
        // an empty list, which is not the user's real data. Keep what we have, no toast.
        if (!(await isSignedInAs(user.id))) {
          cacheable = false
          return rowsRef.current as unknown[]
        }
        const { data, error } = await supabase
          .from(table)
          .select('*')
          .eq('user_id', user.id)
          .order(orderBy, { ascending })
          .limit(500)
        if (error) {
          // Only toast when the browser thinks it is online; offline is expected.
          if (navigator.onLine) pushToast(MSG_LOAD)
          // Keep whatever we already have rather than blanking the view.
          return rowsRef.current as unknown[]
        }
        const fetched = (data ?? []) as Row[]
        // Second guard: an empty answer over local rows is only believed while the session still holds.
        if (fetched.length === 0 && rowsRef.current.length > 0 && !(await isSignedInAs(user.id))) {
          cacheable = false
          return rowsRef.current as unknown[]
        }
        void localDb.replaceAll(table, user.id, fetched, gen)
        return fetched as unknown[]
      })()

      inflightQueries.set(queryKey, fetchPromise)
      try {
        const nextRows = await fetchPromise
        if (cacheable && localDb.getGeneration() === gen) queryCache.set(queryKey, nextRows)
        setRows(nextRows as Row[])
        setLoading(false)
      } finally {
        inflightQueries.delete(queryKey)
      }
    },
    [isGuest, user, queryKey, table, orderBy, ascending, pushToast],
  )

  useEffect(() => {
    refetch()
  }, [refetch])

  // Refresh from the server when the connection returns.
  useEffect(() => {
    if (isGuest || !user) return
    const handler = () => {
      void refetch(true)
    }
    window.addEventListener('online', handler)
    return () => window.removeEventListener('online', handler)
  }, [isGuest, user, refetch])

  const create = async (values: Insert, opts?: MutationOpts) => {
    if (isGuest) {
      const newRow = {
        id: crypto.randomUUID(),
        created_at: new Date().toISOString(),
        ...values,
      } as unknown as Row
      setRowsAndCache(prev => [...prev, newRow])
      return newRow
    }

    const gen = localDb.getGeneration()
    const { data, error } = await supabase
      .from(table)
      .insert(values as never)
      .select()
      .single()
    if (error) {
      if (!opts?.silent) pushToast(MSG_SAVE)
      throw error
    }
    if (data) {
      setRowsAndCache(prev => [...prev, data as Row])
      void localDb.put(table, data as Row, gen)
    }
    return data as Row
  }

  const update = async (id: string, updates: Partial<Insert>, opts?: MutationOpts) => {
    if (isGuest) {
      const updated = { ...rows.find(r => r.id === id)!, ...updates } as Row
      setRowsAndCache(prev => prev.map(r => (r.id === id ? updated : r)))
      return updated
    }

    const gen = localDb.getGeneration()
    const { data, error } = await supabase
      .from(table)
      .update(updates as never)
      .eq('id', id)
      .select()
      .single()
    if (error) {
      if (!opts?.silent) pushToast(MSG_SAVE)
      throw error
    }
    if (data) {
      setRowsAndCache(prev => prev.map(r => (r.id === id ? (data as Row) : r)))
      void localDb.put(table, data as Row, gen)
    }
    return data as Row
  }

  const remove = async (id: string, opts?: MutationOpts) => {
    if (isGuest) {
      setRowsAndCache(prev => prev.filter(r => r.id !== id))
      return
    }

    const gen = localDb.getGeneration()
    const { error } = await supabase.from(table).delete().eq('id', id)
    if (error) {
      if (!opts?.silent) pushToast(MSG_DELETE)
      throw error
    }
    setRowsAndCache(prev => prev.filter(r => r.id !== id))
    void localDb.remove(table, id, gen)
  }

  return { rows, setRows: setRowsAndCache, loading, refetch, create, update, remove }
}
