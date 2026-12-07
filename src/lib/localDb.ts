// Local IndexedDB copy of the user's data, used so screens can render with no
// network. Every function resolves to an empty value / no-op instead of
// throwing, so a missing or broken IndexedDB never reaches the UI.

const DB_NAME = 'muffin-time'
// Bump this and add the new store in onupgradeneeded (e.g. an 'outbox' store).
const DB_VERSION = 1
const META_STORE = 'meta'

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

/** Empties every store (used when the signed-in user changes).
 *  Stage 3 note: once an outbox store exists, clearAll must not drop unsent writes
 *  silently. Flush the outbox first, or keep that store out of this clear. */
export async function clearAll(): Promise<void> {
  generation++
  try {
    const db = await openDb()
    if (!db) return
    await transact<void>(Array.from(db.objectStoreNames), 'readwrite', undefined, tx => {
      for (const name of Array.from(tx.objectStoreNames)) tx.objectStore(name).clear()
    })
  } catch {
    // Nothing to clear.
  }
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
