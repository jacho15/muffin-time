// Local IndexedDB copy of the user's data, used so screens can render with no
// network. Every function resolves to an empty value / no-op instead of
// throwing, so a missing or broken IndexedDB never reaches the UI.

const DB_NAME = 'muffin-time'
// Bump this and add the new store in onupgradeneeded. v2 added the 'outbox' store.
const DB_VERSION = 2
const META_STORE = 'meta'
const OUTBOX_STORE = 'outbox'

export const LOCAL_TABLES = [
  'calendars',
  'events',
  'subjects',
  'subsections',
  'focus_sessions',
  'todos',
  'assignments',
  'user_settings',
  'expenses',
  'workout_logs',
  'period_logs',
  'recurrence_exceptions',
] as const

type Row = { id: string; user_id?: string }

/** A write made locally that still has to reach Supabase. */
export interface OutboxEntry {
  /** Auto-increment key: the order the writes were made in. */
  seq: number
  user_id: string
  table: string
  /** 'delete_where' deletes every row matching {parent_type, parent_id} in the payload; its row_id is only a label. */
  op: 'insert' | 'update' | 'delete' | 'upsert' | 'delete_where'
  row_id: string
  payload: Record<string, unknown>
  on_conflict?: string
  created_at: string
  /** How many times the server answered with a retryable error (5xx, 408, 429). Lost connections do not count. */
  attempts: number
  last_error?: string
  /** Set (ms since epoch) while a send is in progress, so no tab edits the entry meanwhile. */
  sending_at?: number
  /** Token of the send that claimed the entry. Only that send may remove or release it. */
  claim?: string
}

export type NewOutboxEntry = Omit<OutboxEntry, 'seq'>

/** What outboxApply should do, decided from the user's current entries. */
export interface OutboxPlan {
  remove?: number[]
  replace?: OutboxEntry[]
  add?: NewOutboxEntry
}

let dbPromise: Promise<IDBDatabase | null> | null = null

// Bumped by clearAll(). A caller captures it before an async operation (a fetch,
// a server write) and passes it to the write helpers below, so a result that
// arrives after a sign-out is dropped instead of re-writing the old user's rows.
let generation = 0

export function getGeneration(): number {
  return generation
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  const attempt = new Promise<IDBDatabase | null>(resolve => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null)
        return
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        for (const table of LOCAL_TABLES) {
          if (!db.objectStoreNames.contains(table)) {
            db.createObjectStore(table, { keyPath: 'id' }).createIndex('user_id', 'user_id')
          }
        }
        if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE)
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
          db.createObjectStore(OUTBOX_STORE, { keyPath: 'seq', autoIncrement: true }).createIndex('user_id', 'user_id')
        }
      }
      request.onsuccess = () => {
        const db = request.result
        // The connection was closed (by us, another tab upgrading, or the browser):
        // forget it so the next call opens a fresh one.
        const reset = () => {
          try {
            db.close()
          } catch {
            // Already closed.
          }
          if (dbPromise === attempt) dbPromise = null
        }
        db.onversionchange = reset
        db.onclose = reset
        resolve(db)
      }
      request.onerror = () => resolve(null)
      // Blocked means another connection still holds the old version. Keep waiting:
      // onsuccess fires once it closes, so the new connection is not orphaned.
      request.onblocked = () => {}
    } catch {
      resolve(null)
    }
  })
  dbPromise = attempt
  // Don't remember a failed open, so a later call can try again.
  void attempt.then(db => {
    if (!db && dbPromise === attempt) dbPromise = null
  })
  return attempt
}

/** Runs `work` in one transaction. `work` queues requests and may return a
 *  getter for the result, which is read once the transaction has committed. */
async function transact<T>(
  stores: string[],
  mode: IDBTransactionMode,
  fallback: T,
  work: (tx: IDBTransaction) => (() => T) | void,
  gen?: number,
): Promise<T> {
  try {
    const db = await openDb()
    if (!db) return fallback
    // Opening can take a while: re-check that nothing was cleared meanwhile.
    if (gen !== undefined && gen !== generation) return fallback
    return await new Promise<T>(resolve => {
      try {
        const tx = db.transaction(stores, mode)
        const getResult = work(tx)
        tx.oncomplete = () => resolve(getResult ? getResult() : fallback)
        tx.onerror = () => resolve(fallback)
        tx.onabort = () => resolve(fallback)
      } catch {
        resolve(fallback)
      }
    })
  } catch {
    return fallback
  }
}

export function getAll<T = Row>(table: string, userId: string): Promise<T[]> {
  return transact<T[]>([table], 'readonly', [], tx => {
    const request = tx.objectStore(table).index('user_id').getAll(userId)
    return () => request.result as T[]
  })
}

// The write helpers below take an optional `gen` from getGeneration(), captured
// before the async work that produced the data. If clearAll() ran since, the write is skipped.

/** Replaces all of one user's rows in a table in a single transaction. */
export async function replaceAll(table: string, userId: string, rows: Row[], gen?: number): Promise<void> {
  await transact<void>(
    [table],
    'readwrite',
    undefined,
    tx => {
      const store = tx.objectStore(table)
      const keys = store.index('user_id').getAllKeys(userId)
      keys.onsuccess = () => {
        for (const key of keys.result) store.delete(key)
        for (const row of rows) store.put(row)
      }
    },
    gen,
  )
}

export async function put(table: string, row: Row, gen?: number): Promise<void> {
  await putMany(table, [row], gen)
}

export async function putMany(table: string, rows: Row[], gen?: number): Promise<void> {
  if (rows.length === 0) return
  await transact<void>(
    [table],
    'readwrite',
    undefined,
    tx => {
      const store = tx.objectStore(table)
      for (const row of rows) store.put(row)
    },
    gen,
  )
}

export async function remove(table: string, id: string, gen?: number): Promise<void> {
  await transact<void>(
    [table],
    'readwrite',
    undefined,
    tx => {
      tx.objectStore(table).delete(id)
    },
    gen,
  )
}

export function getMeta<T = unknown>(key: string): Promise<T | undefined> {
  return transact<T | undefined>([META_STORE], 'readonly', undefined, tx => {
    const request = tx.objectStore(META_STORE).get(key)
    return () => request.result as T | undefined
  })
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await transact<void>([META_STORE], 'readwrite', undefined, tx => {
    tx.objectStore(META_STORE).put(value, key)
  })
}

/** Empties every data store and meta (used when the signed-in user changes).
 *  The outbox is NOT cleared: unsent edits must survive a sign-in or refresh.
 *  Use clearOutbox for that, once the user has chosen to discard them. */
export async function clearAll(): Promise<void> {
  generation++
  try {
    const db = await openDb()
    if (!db) return
    const stores = Array.from(db.objectStoreNames).filter(name => name !== OUTBOX_STORE)
    await transact<void>(stores, 'readwrite', undefined, tx => {
      for (const name of stores) tx.objectStore(name).clear()
    })
  } catch {
    // Nothing to clear.
  }
}

// Outbox: writes waiting to be sent. Same rule as above: failures resolve to an
// empty value instead of throwing.

/** Reads one user's entries (oldest first) and applies `plan` to them in one
 *  transaction, so two tabs cannot interleave a read and a write. Resolves to the
 *  seq of the added entry, null if the plan added nothing, or undefined if the
 *  database failed (nothing was written). */
export function outboxApply(
  userId: string,
  plan: (entries: OutboxEntry[]) => OutboxPlan,
): Promise<number | null | undefined> {
  return transact<number | null | undefined>([OUTBOX_STORE], 'readwrite', undefined, tx => {
    const store = tx.objectStore(OUTBOX_STORE)
    let added: number | null = null
    const request = store.index('user_id').getAll(userId)
    request.onsuccess = () => {
      const entries = (request.result as OutboxEntry[]).sort((a, b) => a.seq - b.seq)
      const { remove: removals, replace, add } = plan(entries)
      for (const seq of removals ?? []) store.delete(seq)
      for (const entry of replace ?? []) store.put(entry)
      if (add) {
        const put = store.add(add)
        put.onsuccess = () => {
          added = put.result as number
        }
      }
    }
    return () => added
  })
}

/** One user's pending entries, oldest first. */
export function outboxList(userId: string): Promise<OutboxEntry[]> {
  return transact<OutboxEntry[]>([OUTBOX_STORE], 'readonly', [], tx => {
    const request = tx.objectStore(OUTBOX_STORE).index('user_id').getAll(userId)
    return () => (request.result as OutboxEntry[]).sort((a, b) => a.seq - b.seq)
  })
}

/** True when the user has unsent entries for the table. Also true when the outbox
 *  cannot be read: callers use this to protect local rows, so doubt means "pending". */
export async function outboxHasPending(userId: string, table: string): Promise<boolean> {
  // No database at all (unsupported or blocked): nothing can be queued, so the
  // network must stay the source of truth. Only a failed READ counts as pending.
  if (!(await openDb())) return false
  const entries = await transact<OutboxEntry[] | null>([OUTBOX_STORE], 'readonly', null, tx => {
    const request = tx.objectStore(OUTBOX_STORE).index('user_id').getAll(userId)
    return () => request.result as OutboxEntry[]
  })
  return entries === null || entries.some(e => e.table === table)
}

export async function outboxRemove(seq: number): Promise<void> {
  await transact<void>([OUTBOX_STORE], 'readwrite', undefined, tx => {
    tx.objectStore(OUTBOX_STORE).delete(seq)
  })
}

/** In one transaction: takes the user's oldest entry, marks it as being sent and
 *  returns it as stored at that moment. Resolves to null when the outbox is empty
 *  and to undefined if the database failed. */
export function outboxClaimHead(userId: string, now = Date.now()): Promise<OutboxEntry | null | undefined> {
  return transact<OutboxEntry | null | undefined>([OUTBOX_STORE], 'readwrite', undefined, tx => {
    const store = tx.objectStore(OUTBOX_STORE)
    let claimed: OutboxEntry | null = null
    const request = store.index('user_id').getAll(userId)
    request.onsuccess = () => {
      const [head] = (request.result as OutboxEntry[]).sort((a, b) => a.seq - b.seq)
      if (!head) return
      claimed = { ...head, sending_at: now, claim: crypto.randomUUID() }
      store.put(claimed)
    }
    return () => claimed
  })
}

/** Ends a claim, but only if the entry is still the one that was claimed (same token).
 *  Without `changes` the entry is removed (it was sent). With `changes` they are merged
 *  in and the claim is released (it will be sent again). An entry that was changed or
 *  removed meanwhile is left alone. */
export async function outboxSettle(
  seq: number,
  claim: string,
  changes?: Partial<Omit<OutboxEntry, 'seq'>>,
): Promise<void> {
  await transact<void>([OUTBOX_STORE], 'readwrite', undefined, tx => {
    const store = tx.objectStore(OUTBOX_STORE)
    const request = store.get(seq)
    request.onsuccess = () => {
      const entry = request.result as OutboxEntry | undefined
      if (!entry || entry.claim !== claim) return
      if (changes) store.put({ ...entry, ...changes, sending_at: undefined, claim: undefined })
      else store.delete(seq)
    }
  })
}

/** Merges `changes` into one entry. Does nothing if the entry is gone. */
export async function outboxUpdate(seq: number, changes: Partial<Omit<OutboxEntry, 'seq'>>): Promise<void> {
  await transact<void>([OUTBOX_STORE], 'readwrite', undefined, tx => {
    const store = tx.objectStore(OUTBOX_STORE)
    const request = store.get(seq)
    request.onsuccess = () => {
      if (request.result) store.put({ ...request.result, ...changes })
    }
  })
}

/** Pending entries for a user, optionally for one table. */
export async function outboxCount(userId: string, table?: string): Promise<number> {
  const entries = await outboxList(userId)
  return table ? entries.filter(e => e.table === table).length : entries.length
}

export async function outboxRemoveForRow(userId: string, table: string, rowId: string): Promise<void> {
  await outboxApply(userId, entries => ({
    remove: entries.filter(e => e.table === table && e.row_id === rowId).map(e => e.seq),
  }))
}

/** Drops unsent edits: one user's, or everyone's when no id is given. */
export async function clearOutbox(userId?: string): Promise<void> {
  await transact<void>([OUTBOX_STORE], 'readwrite', undefined, tx => {
    const store = tx.objectStore(OUTBOX_STORE)
    if (userId === undefined) {
      store.clear()
      return
    }
    const keys = store.index('user_id').getAllKeys(userId)
    keys.onsuccess = () => {
      for (const key of keys.result) store.delete(key)
    }
  })
}

/** Drops the unsent edits of every user except this one (another user signed in on this device). */
export async function clearOutboxExcept(userId: string): Promise<void> {
  await transact<void>([OUTBOX_STORE], 'readwrite', undefined, tx => {
    const store = tx.objectStore(OUTBOX_STORE)
    const all = store.getAll()
    all.onsuccess = () => {
      for (const entry of all.result as OutboxEntry[]) if (entry.user_id !== userId) store.delete(entry.seq)
    }
  })
}

/** Closes the connection so the next call reopens it (used by tests). */
export async function closeDb(): Promise<void> {
  const pending = dbPromise
  dbPromise = null
  try {
    ;(await pending)?.close()
  } catch {
    // Already closed.
  }
}
