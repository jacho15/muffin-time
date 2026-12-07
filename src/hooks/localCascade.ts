// What the server does by itself when a subject or subsection is deleted (foreign keys),
// done on this device too, so the screen, the local copy and the outbox agree with it
// before the delete reaches the server.
import * as localDb from '../lib/localDb'
import * as syncEngine from '../lib/syncEngine'
import { queryCache } from '../lib/tableCache'
import type { FocusSession, Subsection } from '../types/database'
import { bumpTableVersion, notifyTableChanged } from './useSupabaseTable'

// Where the hooks for these tables keep their rows in the shared cache.
const CACHE_KEYS = {
  subsections: 'subsections:created_at:asc',
  focus_sessions: 'focus_sessions:start_time:desc',
} as const
type CascadeTable = keyof typeof CACHE_KEYS

/** The rows this device knows for the table: the shared cache plus the local database.
 *  `uid` is null for a guest, who has no local database. */
async function knownRows<Row extends { id: string }>(table: CascadeTable, uid: string | null): Promise<Row[]> {
  const cached = (queryCache.get(CACHE_KEYS[table]) as Row[] | undefined) ?? []
  if (!uid) return cached
  const ids = new Set(cached.map(r => r.id))
  return [...cached, ...(await localDb.getAll<Row>(table, uid)).filter(r => !ids.has(r.id))]
}

/** Removes the matching rows from the cache and the local database and drops their queued writes. */
async function dropRows<Row extends { id: string }>(
  table: CascadeTable,
  uid: string | null,
  match: (row: Row) => boolean,
  reference: { column: string; value: string },
) {
  // A fetch that began before this must not write the rows back.
  bumpTableVersion(table)
  const doomed = (await knownRows<Row>(table, uid)).filter(match)
  // First, so the engine cannot send a write for a row that no longer has a parent.
  if (uid) {
    await syncEngine.cancelQueued(
      uid,
      table,
      doomed.map(r => r.id),
      reference,
    )
  }
  const cached = queryCache.get(CACHE_KEYS[table]) as Row[] | undefined
  if (cached)
    queryCache.set(
      CACHE_KEYS[table],
      cached.filter(r => !match(r)),
    )
  if (uid) {
    const gen = localDb.getGeneration()
    await Promise.all(doomed.map(r => localDb.remove(table, r.id, gen)))
  }
  bumpTableVersion(table)
  notifyTableChanged(table)
}

/** A subject is going away: its subsections and focus sessions go with it (on delete cascade),
 *  and so do their queued writes. */
export async function dropSubjectChildren(uid: string | null, subjectId: string) {
  const reference = { column: 'subject_id', value: subjectId }
  await dropRows<Subsection>('subsections', uid, s => s.subject_id === subjectId, reference)
  await dropRows<FocusSession>('focus_sessions', uid, s => s.subject_id === subjectId, reference)
}

/** A subsection is going away: its sessions stay but lose the link (on delete set null),
 *  also in their queued writes, which would otherwise fail on the missing subsection. */
export async function detachSubsectionSessions(uid: string | null, subsectionId: string) {
  bumpTableVersion('focus_sessions')
  const affected = (await knownRows<FocusSession>('focus_sessions', uid)).filter(s => s.subsection_id === subsectionId)
  if (uid) await syncEngine.nullQueuedReference(uid, 'focus_sessions', 'subsection_id', subsectionId)
  const key = CACHE_KEYS.focus_sessions
  const cached = queryCache.get(key) as FocusSession[] | undefined
  if (cached)
    queryCache.set(
      key,
      cached.map(s => (s.subsection_id === subsectionId ? { ...s, subsection_id: null } : s)),
    )
  if (uid) {
    await localDb.putMany(
      'focus_sessions',
      affected.map(s => ({ ...s, subsection_id: null })),
      localDb.getGeneration(),
    )
  }
  bumpTableVersion('focus_sessions')
  notifyTableChanged('focus_sessions')
}
