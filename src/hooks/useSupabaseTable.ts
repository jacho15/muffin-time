import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { queryCache, inflightQueries } from '../lib/tableCache'
import * as localDb from '../lib/localDb'
import { isSignedInAs } from '../lib/session'
import * as syncEngine from '../lib/syncEngine'
import { useAuth } from './useAuth'
import { useToast } from './useToast'

/** Pass `silent: true` when the caller surfaces the error itself (e.g. an inline
 *  form message), so the shared toast doesn't also fire and the error re-throws. */
export type MutationOpts = { silent?: boolean }

const MSG_SAVE = "Couldn't save your changes. Check your connection and try again."
const TABLE_LABELS: Record<string, string> = {
  calendars: 'calendar',
  events: 'event',
  subjects: 'subject',
  subsections: 'subsection',
  todos: 'task',
  assignments: 'assignment',
  expenses: 'expense',
  workout_logs: 'workout',
  period_logs: 'period log',
  focus_sessions: 'focus session',
  recurrence_exceptions: 'recurring-event change',
  user_settings: 'setting',
}
const MSG_UNDONE = (table: string) =>
  `Couldn't save a change to your ${TABLE_LABELS[table] ?? 'data'}, so it was undone.`
const MSG_LOAD = "Couldn't load your latest data. Check your connection."

/** What a new row looks like locally before the server answers: nullable columns are
 *  null and the other database defaults are filled in. These are only for the local
 *  copy; the outbox sends just what the caller gave, and the next fetch replaces the row. */
export const TABLE_DEFAULTS: Record<string, Record<string, unknown>> = {
  calendars: { visible: true },
  events: { description: null, recurrence: null, recurrence_until: null },
  subjects: { archived: false, position: null },
  subsections: {},
  focus_sessions: { subsection_id: null, end_time: null, duration_seconds: null },
  todos: {
    description: null,
    due_date: null,
    completed: false,
    type: null,
    status: null,
    course: null,
    recurrence: null,
    recurrence_until: null,
    position: null,
  },
  assignments: {
    description: null,
    course: null,
    completed: false,
    type: null,
    status: null,
    recurrence: null,
    recurrence_until: null,
    position: null,
  },
  expenses: { note: null, card: null },
  workout_logs: { note: null },
  period_logs: { flow: null, symptoms: null, mood: null, notes: null },
  recurrence_exceptions: { overrides: null },
}

// Counts local changes per table (a write, or a reconcile after the server answered).
// A fetch that started before the count changed is stale and must not overwrite local rows.
const tableVersions = new Map<string, number>()
const tableVersion = (table: string) => tableVersions.get(table) ?? 0
export const bumpTableVersion = (table: string) => tableVersions.set(table, tableVersion(table) + 1)

// Code that changes a table's shared cache outside a hook instance (a cascade) tells the
// mounted instances to read it again.
const TABLE_CHANGED_EVENT = 'muffin:table-changed'
export const notifyTableChanged = (table: string) =>
  window.dispatchEvent(new CustomEvent(TABLE_CHANGED_EVENT, { detail: table }))

// Several mounted hooks hear about the same failed batch: toast it once.
const TOAST_WINDOW_MS = 3000
const lastUndoneToast = new Map<string, number>()

const withoutUndefined = (values: object) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))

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
      const versionAtStart = tableVersion(table)
      let cacheable = true
      // The newest local rows: the shared cache is written synchronously by every local change.
      const latestLocal = () => ((queryCache.get(queryKey) as Row[] | undefined) ?? rowsRef.current) as unknown[]
      const fetchPromise = (async () => {
        // Without a session for this user the request goes out as anon and RLS returns
        // an empty list, which is not the user's real data. Keep what we have, no toast.
        if (!(await isSignedInAs(user.id))) {
          cacheable = false
          return latestLocal()
        }
        // Unsent local edits are newer than anything the server knows: keep local rows.
        // The engine tells us (onTableSynced) when to refetch.
        if (await syncEngine.hasPending(user.id, table)) {
          cacheable = false
          return latestLocal()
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
          return latestLocal()
        }
        const fetched = (data ?? []) as Row[]
        // Second guard: an empty answer over local rows is only believed while the session still holds.
        if (fetched.length === 0 && rowsRef.current.length > 0 && !(await isSignedInAs(user.id))) {
          cacheable = false
          return latestLocal()
        }
        // The answer predates a local change (or another tab queued one): it is stale.
        // Checked last, with no await between this check and the write below.
        const pendingNow = await syncEngine.hasPending(user.id, table)
        if (pendingNow || tableVersion(table) !== versionAtStart) {
          cacheable = false
          return latestLocal()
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

  // Another part of the app changed this table's shared cache: show it.
  useEffect(() => {
    const handler = (event: Event) => {
      if ((event as CustomEvent<string>).detail === table) void refetch()
    }
    window.addEventListener(TABLE_CHANGED_EVENT, handler)
    return () => window.removeEventListener(TABLE_CHANGED_EVENT, handler)
  }, [table, refetch])

  // Refresh from the server when the connection returns.
  useEffect(() => {
    if (isGuest || !user) return
    const handler = () => {
      void refetch(true)
    }
    window.addEventListener('online', handler)
    return () => window.removeEventListener('online', handler)
  }, [isGuest, user, refetch])

  // The engine sent everything for this table, or the server refused a write: the server
  // is now the truth. Mark the table changed so a fetch already in flight is discarded.
  useEffect(() => {
    if (isGuest || !user) return
    const reconcile = () => {
      bumpTableVersion(table)
      inflightQueries.delete(queryKey)
      void refetch(true)
    }
    const offSynced = syncEngine.onTableSynced(table, reconcile)
    const offFailed = syncEngine.onFailed(failure => {
      if (failure.table !== table) return
      const now = Date.now()
      if (now - (lastUndoneToast.get(table) ?? -Infinity) > TOAST_WINDOW_MS) {
        lastUndoneToast.set(table, now)
        pushToast(MSG_UNDONE(table))
      }
      reconcile()
    })
    return () => {
      offSynced()
      offFailed()
    }
  }, [isGuest, user, table, queryKey, refetch, pushToast])

  // Local-first: change state, the shared cache and IndexedDB now, queue the server call,
  // and return without waiting for the network. The sync engine sends it later.
  const queueWrite = async (
    entry: Pick<syncEngine.EnqueueInput, 'op' | 'row_id' | 'payload' | 'on_conflict'>,
    undo: () => void,
    opts?: MutationOpts,
  ) => {
    try {
      await syncEngine.enqueue({ ...entry, table, user_id: user!.id })
    } catch (error) {
      undo()
      if (!opts?.silent) pushToast(MSG_SAVE)
      throw error
    }
  }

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
    if (!user) throw new Error('Not signed in')

    const gen = localDb.getGeneration()
    const given = withoutUndefined(values as object)
    const id = (given.id as string | undefined) ?? crypto.randomUUID()
    const created_at = (given.created_at as string | undefined) ?? new Date().toISOString()
    const payload = { ...given, id, user_id: user.id, created_at }
    const row = { ...TABLE_DEFAULTS[table], ...payload } as unknown as Row

    bumpTableVersion(table)
    setRowsAndCache(prev => [...prev, row])
    void localDb.put(table, row, gen)
    await queueWrite(
      { op: 'insert', row_id: id, payload },
      () => {
        setRowsAndCache(prev => prev.filter(r => r.id !== id))
        void localDb.remove(table, id, gen)
      },
      opts,
    )
    return row
  }

  /** Insert, or update the local row that has the same values in the `onConflict` columns
   *  (comma-separated, as in Supabase). The existing row's id is reused, so the server
   *  upsert lands on the same row. */
  const upsert = async (values: Insert, onConflict: string, opts?: MutationOpts) => {
    const given = withoutUndefined(values as object)
    const columns = onConflict.split(',')
    const existing = ((queryCache.get(queryKey) as Row[] | undefined) ?? rowsRef.current).find(r =>
      columns.every(c => (r as Record<string, unknown>)[c] === given[c]),
    )
    if (isGuest) {
      // Memory only, like the other guest writes: no queue and no sign-in.
      const guestRow = {
        ...TABLE_DEFAULTS[table],
        ...existing,
        ...given,
        id: existing?.id ?? (given.id as string | undefined) ?? crypto.randomUUID(),
        created_at:
          ((existing as Record<string, unknown> | undefined)?.created_at as string | undefined) ??
          (given.created_at as string | undefined) ??
          new Date().toISOString(),
      } as unknown as Row
      setRowsAndCache(prev =>
        prev.some(r => r.id === guestRow.id)
          ? prev.map(r => (r.id === guestRow.id ? guestRow : r))
          : [...prev, guestRow],
      )
      return guestRow
    }
    if (!user) throw new Error('Not signed in')

    const gen = localDb.getGeneration()
    const id = existing?.id ?? (given.id as string | undefined) ?? crypto.randomUUID()
    const created_at =
      ((existing as Record<string, unknown> | undefined)?.created_at as string | undefined) ??
      (given.created_at as string | undefined) ??
      new Date().toISOString()
    const payload = { ...given, id, user_id: user.id, created_at }
    const row = { ...TABLE_DEFAULTS[table], ...existing, ...payload } as unknown as Row

    bumpTableVersion(table)
    setRowsAndCache(prev => (prev.some(r => r.id === id) ? prev.map(r => (r.id === id ? row : r)) : [...prev, row]))
    void localDb.put(table, row, gen)
    await queueWrite(
      { op: 'upsert', row_id: id, payload, on_conflict: onConflict },
      () => {
        setRowsAndCache(prev =>
          existing ? prev.map(r => (r.id === id ? existing : r)) : prev.filter(r => r.id !== id),
        )
        if (existing) void localDb.put(table, existing, gen)
        else void localDb.remove(table, id, gen)
      },
      opts,
    )
    return row
  }

  const update = async (id: string, updates: Partial<Insert>, opts?: MutationOpts) => {
    if (isGuest) {
      const updated = { ...rows.find(r => r.id === id)!, ...updates } as Row
      setRowsAndCache(prev => prev.map(r => (r.id === id ? updated : r)))
      return updated
    }
    if (!user) throw new Error('Not signed in')

    const inMemory = () => ((queryCache.get(queryKey) as Row[] | undefined) ?? rowsRef.current).find(r => r.id === id)
    let current = inMemory()
    let fromLocalCopy = false
    // Not loaded in this tab yet (e.g. a timer restored after a reload): the local copy has it.
    if (!current) {
      const version = tableVersion(table)
      current = (await localDb.getAll<Row>(table, user.id)).find(r => r.id === id)
      fromLocalCopy = true
      // A local change (maybe a delete of this row) landed during the read: trust the memory copy instead.
      if (tableVersion(table) !== version) current = inMemory()
    }
    const gen = localDb.getGeneration()
    const payload = withoutUndefined(updates as object)
    // No local row at all (wiped by a sign-in, or no local database): the server still has the row,
    // and an update by id is harmless if it does not. Queue it and skip the local copy.
    const updated = { ...current, id, ...payload } as Row

    bumpTableVersion(table)
    if (current) {
      setRowsAndCache(prev => prev.map(r => (r.id === id ? updated : r)))
      // A row read from the local copy is written back before queuing, so a later delete cannot be overtaken.
      const written = localDb.put(table, updated, gen)
      if (fromLocalCopy) await written
      else void written
    }
    await queueWrite(
      { op: 'update', row_id: id, payload },
      () => {
        if (!current) return
        setRowsAndCache(prev => prev.map(r => (r.id === id ? current : r)))
        void localDb.put(table, current, gen)
      },
      opts,
    )
    return updated
  }

  const remove = async (id: string, opts?: MutationOpts) => {
    if (isGuest) {
      setRowsAndCache(prev => prev.filter(r => r.id !== id))
      return
    }
    if (!user) throw new Error('Not signed in')

    const current = ((queryCache.get(queryKey) as Row[] | undefined) ?? rowsRef.current).find(r => r.id === id)
    const gen = localDb.getGeneration()

    bumpTableVersion(table)
    setRowsAndCache(prev => prev.filter(r => r.id !== id))
    void localDb.remove(table, id, gen)
    await queueWrite(
      { op: 'delete', row_id: id, payload: {} },
      () => {
        if (!current) return
        setRowsAndCache(prev => [...prev, current])
        void localDb.put(table, current, gen)
      },
      opts,
    )
  }

  /** Deletes every row whose `parent_type` and `parent_id` match, including rows this tab never loaded
   *  (the server does the match). Rows known here (shared cache and local database) disappear now and
   *  their queued writes are dropped; the delete is queued behind everything already waiting. */
  const removeWhere = async (match: { parent_type: string; parent_id: string }, opts?: MutationOpts) => {
    const matches = (r: Row) =>
      Object.entries(match).every(([column, value]) => (r as Record<string, unknown>)[column] === value)
    if (isGuest) {
      setRowsAndCache(prev => prev.filter(r => !matches(r)))
      return
    }
    if (!user) throw new Error('Not signed in')

    const gen = localDb.getGeneration()
    bumpTableVersion(table)
    // Read the shared cache and the local database, not render state: either may hold rows the other lacks.
    const known = new Map<string, Row>()
    for (const r of await localDb.getAll<Row>(table, user.id)) if (matches(r)) known.set(r.id, r)
    for (const r of (queryCache.get(queryKey) as Row[] | undefined) ?? rowsRef.current)
      if (matches(r)) known.set(r.id, r)
    const removed = Array.from(known.values())

    bumpTableVersion(table)
    setRowsAndCache(prev => prev.filter(r => !matches(r)))
    await Promise.all(removed.map(r => localDb.remove(table, r.id, gen)))
    await syncEngine.cancelQueued(
      user.id,
      table,
      removed.map(r => r.id),
    )
    await queueWrite(
      { op: 'delete_where', row_id: `${match.parent_type}:${match.parent_id}`, payload: match },
      () => {
        setRowsAndCache(prev => [...prev, ...removed])
        void localDb.putMany(table, removed, gen)
      },
      opts,
    )
  }

  return { rows, setRows: setRowsAndCache, loading, refetch, create, upsert, update, remove, removeWhere }
}
