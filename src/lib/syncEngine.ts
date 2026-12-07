// Sends the writes saved in the local outbox to Supabase. Module singleton, no React.
//
// Writes are local-first: the UI and IndexedDB change right away and the matching
// server call waits in the outbox. This engine sends the outbox strictly in order
// (so a calendar is created before the events inside it), one entry at a time.
import { supabase } from './supabase'
import * as localDb from './localDb'
import type { OutboxEntry, OutboxPlan } from './localDb'
import { isSignedInAs } from './session'
import { queryCache } from './tableCache'

export type EnqueueInput = Pick<OutboxEntry, 'user_id' | 'table' | 'op' | 'row_id' | 'payload' | 'on_conflict'>

export interface SyncStatus {
  pending: number
  syncing: boolean
  lastError: string | null
  /** Sending keeps failing for a reason other than a lost connection or a missing session. */
  stuck: boolean
  /** Writes are queued but there is no session for this user yet. */
  waitingForSignIn: boolean
}

export interface SyncFailure {
  table: string
  rowId: string
  message: string
}

const LOCK_NAME = 'muffin-sync'
const BACKOFF_START_MS = 1000
const BACKOFF_MAX_MS = 60_000
// Each request is aborted after this long and counts as a lost connection.
const SEND_TIMEOUT_MS = 30_000
// An entry marked as being sent is left alone by compaction for this long. After
// that the sending tab is assumed to be gone. Must stay well above SEND_TIMEOUT_MS
// (a send may try twice after an auth refresh).
const SENDING_TTL_MS = 120_000
// Server-answered retryable errors (5xx, 408, 429) allowed per entry before it is dropped.
const MAX_ATTEMPTS = 8
// The status counts as stuck after this many server-answered failures of one entry,
// or when failures go on this long while the browser is online.
const STUCK_ATTEMPTS = 3
const STUCK_AFTER_MS = 60_000

const isSending = (entry: OutboxEntry, now: number) =>
  entry.sending_at !== undefined && now - entry.sending_at < SENDING_TTL_MS
const isInsertLike = (entry: OutboxEntry) => entry.op === 'insert' || entry.op === 'upsert'

/** Decides how a new write joins the outbox. Entries being sent are never changed:
 *  a new entry is appended after them instead. */
export function planEnqueue(entries: OutboxEntry[], input: EnqueueInput, now = Date.now()): OutboxPlan {
  const fresh = { ...input, created_at: new Date(now).toISOString(), attempts: 0 }
  // Never merged with anything: it keeps its place in the queue, behind the writes it must follow.
  if (input.op === 'delete_where') return { add: fresh }
  const sameRow = entries.filter(e => e.table === input.table && e.row_id === input.row_id)

  if (input.op === 'update') {
    const last = sameRow[sameRow.length - 1]
    // Merging into an older entry moves this edit earlier in the queue. That is unsafe
    // if a row created after that entry could be referenced by it (a foreign key).
    const movesPastInsert = (target: OutboxEntry) =>
      entries.some(
        e => e.seq > target.seq && isInsertLike(e) && !(e.table === input.table && e.row_id === input.row_id),
      )
    if (last && last.op !== 'delete' && !isSending(last, now) && !movesPastInsert(last)) {
      // The claim is cleared: a sender that still holds an old claim (after the TTL) must not remove the merged entry.
      return {
        replace: [{ ...last, payload: { ...last.payload, ...input.payload }, sending_at: undefined, claim: undefined }],
      }
    }
  } else if (input.op === 'delete') {
    const idle = sameRow.filter(e => !isSending(e, now))
    const someSent = idle.length !== sameRow.length
    // The row never reached the server: send nothing at all. Only a plain insert proves
    // that: an upsert keyed on other columns may update a row the server already has.
    if (!someSent && idle.some(e => e.op === 'insert')) return { remove: idle.map(e => e.seq) }
    return { remove: idle.filter(e => e.op !== 'delete').map(e => e.seq), add: fresh }
  }
  return { add: fresh }
}

type SendResult = { error: { message: string; code?: string } | null; status?: number }
// 'network' is a lost connection (never counted against the entry); 'server' is a retryable answer from the server.
type Outcome = 'ok' | 'network' | 'server' | 'auth' | 'permanent'

export function classify({ error, status }: SendResult): Outcome {
  if (!error) return 'ok'
  const code = status ?? (/fetch|network|load failed/i.test(error.message) ? 0 : 400)
  if (code === 401 || error.code === 'PGRST301' || /jwt expired/i.test(error.message)) return 'auth'
  if (code === 0) return 'network'
  if (code === 408 || code === 429 || code >= 500) {
    return typeof navigator !== 'undefined' && !navigator.onLine ? 'network' : 'server'
  }
  return 'permanent'
}

const TIMED_OUT: SendResult = { error: { message: 'Request timed out' }, status: 0 }

async function send(entry: OutboxEntry): Promise<SendResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)
  try {
    const query = supabase.from(entry.table)
    const { signal } = controller
    let result: SendResult
    // Inserts go out as upserts: if the response to an earlier try was lost, sending again is harmless.
    if (entry.op === 'insert' || entry.op === 'upsert') {
      result = await query.upsert(entry.payload as never, { onConflict: entry.on_conflict ?? 'id' }).abortSignal(signal)
    } else if (entry.op === 'update') {
      // No .single(): a row that is already gone is not an error.
      result = await query
        .update(entry.payload as never)
        .eq('id', entry.row_id)
        .abortSignal(signal)
    } else if (entry.op === 'delete_where') {
      const { parent_type, parent_id } = entry.payload
      // Without both filters this would delete every row the user can see: refuse it instead.
      if (typeof parent_type !== 'string' || typeof parent_id !== 'string') {
        return { error: { message: 'Invalid delete_where entry' }, status: 400 }
      }
      result = await query.delete().eq('parent_type', parent_type).eq('parent_id', parent_id).abortSignal(signal)
    } else {
      result = await query.delete().eq('id', entry.row_id).abortSignal(signal)
    }
    return result.error && signal.aborted ? TIMED_OUT : result
  } catch (error) {
    if (controller.signal.aborted) return TIMED_OUT
    return { error: { message: error instanceof Error ? error.message : String(error) }, status: 0 }
  } finally {
    clearTimeout(timer)
  }
}

let userId: string | null = null
let flushPromise: Promise<void> | null = null
let rerun = false
let retryTimer: ReturnType<typeof setTimeout> | null = null
let backoffMs = BACKOFF_START_MS
let enqueueChain: Promise<unknown> = Promise.resolve()
// Tables with writes this tab made or sent since their last "synced" notice.
const touchedTables = new Set<string>()

let status: SyncStatus = { pending: 0, syncing: false, lastError: null, stuck: false, waitingForSignIn: false }
// When the current run of failed sends began (ms), and the timer that marks it stuck.
let failingSince: number | null = null
let stuckTimer: ReturnType<typeof setTimeout> | null = null
const statusListeners = new Set<() => void>()
const syncedListeners = new Map<string, Set<(userId: string) => void>>()
const failedListeners = new Set<(failure: SyncFailure) => void>()

function setStatus(patch: Partial<SyncStatus>) {
  const next = { ...status, ...patch }
  if (
    next.pending === status.pending &&
    next.syncing === status.syncing &&
    next.lastError === status.lastError &&
    next.stuck === status.stuck &&
    next.waitingForSignIn === status.waitingForSignIn
  ) {
    return
  }
  status = next
  for (const listener of Array.from(statusListeners)) listener()
}

function clearStuckTimer() {
  if (stuckTimer) clearTimeout(stuckTimer)
  stuckTimer = null
}

/** A send failed for a reason that may last. `attempts` is the entry's count of server-answered failures. */
function noteFailure(message: string, attempts: number) {
  const now = Date.now()
  failingSince ??= now
  const online = typeof navigator === 'undefined' || navigator.onLine
  const stuck = attempts >= STUCK_ATTEMPTS || (online && now - failingSince > STUCK_AFTER_MS)
  setStatus({ lastError: message, stuck })
  clearStuckTimer()
  if (!stuck) {
    stuckTimer = setTimeout(
      () => {
        stuckTimer = null
        if (failingSince !== null && (typeof navigator === 'undefined' || navigator.onLine)) setStatus({ stuck: true })
      },
      Math.max(0, STUCK_AFTER_MS - (now - failingSince)) + 1,
    )
  }
}

/** Sending works again (or the failing entry was dropped): forget the failures. */
function clearFailure() {
  failingSince = null
  clearStuckTimer()
  setStatus({ lastError: null, stuck: false, waitingForSignIn: false })
}

async function refreshPending() {
  if (!userId) return
  const uid = userId
  const pending = await localDb.outboxCount(uid)
  if (userId === uid) setStatus({ pending })
}

export const getStatus = (): SyncStatus => status

export function subscribe(listener: () => void): () => void {
  statusListeners.add(listener)
  return () => {
    statusListeners.delete(listener)
  }
}

/** Calls `cb` once the outbox holds no more writes for this table (for the current user). */
export function onTableSynced(table: string, cb: (userId: string) => void): () => void {
  const set = syncedListeners.get(table) ?? new Set()
  set.add(cb)
  syncedListeners.set(table, set)
  return () => {
    set.delete(cb)
  }
}

/** Calls `cb` when the server refused a write for good and it was dropped. */
export function onFailed(cb: (failure: SyncFailure) => void): () => void {
  failedListeners.add(cb)
  return () => {
    failedListeners.delete(cb)
  }
}

/** True while this user has unsent writes for the table (any tab). */
export function hasPending(uid: string, table: string): Promise<boolean> {
  return localDb.outboxHasPending(uid, table)
}

/** Saves a write to the outbox (merging it with queued ones when safe) and sends it
 *  as soon as possible. Rejects only if the local database could not store it. */
export function enqueue(input: EnqueueInput): Promise<void> {
  const run = enqueueChain.then(async () => {
    const result = await localDb.outboxApply(input.user_id, entries => planEnqueue(entries, input))
    if (result === undefined) throw new Error("Couldn't save the change on this device.")
    touchedTables.add(input.table)
    void refreshPending()
    if (userId === input.user_id) void flushNow()
  })
  enqueueChain = run.catch(() => undefined)
  return run
}

/** Runs a change to the queued entries after the writes already being added, so the two never interleave. */
function changeQueue(uid: string, plan: (entries: OutboxEntry[], now: number) => OutboxPlan): Promise<void> {
  const run = enqueueChain.then(async () => {
    // A database failure leaves the queue as it was: nothing to undo, and callers have nothing to handle.
    await localDb.outboxApply(uid, entries => plan(entries, Date.now()))
    void refreshPending()
  })
  enqueueChain = run.catch(() => undefined)
  return run
}

/** Drops the queued inserts, upserts and updates for rows that were removed locally, so they are
 *  never sent: the rows with these ids, and any write whose payload has `reference.column` set to
 *  `reference.value` (a row this device never stored, pointing at a parent that is gone).
 *  Entries being sent stay: they are already on their way, and the removal that follows
 *  them in the queue deals with the row on the server. */
export function cancelQueued(
  uid: string,
  table: string,
  rowIds: Iterable<string>,
  reference?: { column: string; value: string },
): Promise<void> {
  const ids = new Set(rowIds)
  return changeQueue(uid, (entries, now) => ({
    remove: entries
      .filter(
        e =>
          e.table === table &&
          (e.op === 'insert' || e.op === 'upsert' || e.op === 'update') &&
          (ids.has(e.row_id) || (reference !== undefined && e.payload[reference.column] === reference.value)) &&
          !isSending(e, now),
      )
      .map(e => e.seq),
  }))
}

/** Sets `column` to null in the queued writes of `table` that point at `value`. Used when the
 *  referenced row is deleted locally and the server would null the reference too (on delete set null),
 *  so a queued write does not fail on a missing row. Entries being sent stay as they are. */
export function nullQueuedReference(uid: string, table: string, column: string, value: string): Promise<void> {
  return changeQueue(uid, (entries, now) => ({
    replace: entries
      .filter(e => e.table === table && e.payload[column] === value && !isSending(e, now))
      .map(e => ({ ...e, payload: { ...e.payload, [column]: null } })),
  }))
}

function clearRetryTimer() {
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
}

function scheduleRetry() {
  clearRetryTimer()
  if (!userId) return
  const delay = backoffMs
  backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS)
  retryTimer = setTimeout(() => {
    retryTimer = null
    void flushNow()
  }, delay)
}

function emit<T>(listeners: Iterable<(value: T) => void>, value: T) {
  for (const listener of Array.from(listeners)) {
    try {
      listener(value)
    } catch (error) {
      console.error('Sync listener failed:', error)
    }
  }
}

/** Tells listeners about touched tables that no longer have queued writes. */
function notifyDrained(uid: string, pendingTables: Set<string>) {
  for (const table of Array.from(touchedTables)) {
    if (pendingTables.has(table)) continue
    touchedTables.delete(table)
    emit(syncedListeners.get(table) ?? [], uid)
  }
}

/** Sends one claimed entry and says how it went. Does not touch the entry unless it is kept for a retry. */
async function attempt(entry: OutboxEntry): Promise<Outcome> {
  let result = await send(entry)
  let outcome = classify(result)
  if (outcome === 'auth') {
    // The token may just be stale: let supabase-js refresh it, then try once more.
    try {
      await supabase.auth.getSession()
    } catch {
      // Still treated as an auth failure below.
    }
    result = await send(entry)
    outcome = classify(result)
  }
  if (outcome === 'ok') return 'ok'
  const message = result.error?.message ?? 'Unknown error'
  const attempts = outcome === 'server' ? entry.attempts + 1 : entry.attempts
  if (outcome === 'server' && attempts >= MAX_ATTEMPTS) outcome = 'permanent'
  if (outcome === 'permanent') {
    await localDb.outboxRemoveForRow(entry.user_id, entry.table, entry.row_id)
    touchedTables.delete(entry.table)
    // Tables nobody is looking at refetch on their next mount instead of reusing a cached list with the dropped edit.
    queryCache.deleteByPrefix(`${entry.table}:`)
    console.error(`Dropped a ${entry.op} on ${entry.table}:`, message)
    emit(failedListeners, { table: entry.table, rowId: entry.row_id, message })
    // The write was undone and the user told: that is not a stuck queue.
    clearFailure()
    return 'permanent'
  }
  await localDb.outboxSettle(entry.seq, entry.claim!, { attempts, last_error: message })
  noteFailure(message, attempts)
  return outcome
}

async function runPass(uid: string): Promise<void> {
  setStatus({ syncing: true })
  try {
    for (;;) {
      if (userId !== uid) return
      const entries = await localDb.outboxList(uid)
      setStatus({ pending: entries.length })
      notifyDrained(uid, new Set(entries.map(e => e.table)))
      if (entries.length === 0) {
        backoffMs = BACKOFF_START_MS
        clearFailure()
        return
      }
      // Never send without a session for this user: it would go out as anon.
      // Checked before claiming, so a claimed entry is sent right away.
      if (!(await isSignedInAs(uid))) {
        setStatus({ lastError: 'Waiting for sign-in', waitingForSignIn: true })
        scheduleRetry()
        return
      }
      if (status.waitingForSignIn) setStatus({ lastError: null, waitingForSignIn: false })
      // Claim the oldest entry and read it in one transaction: what is sent is exactly
      // what was claimed, and from now on compaction leaves the entry alone.
      const next = await localDb.outboxClaimHead(uid)
      if (next === undefined) {
        noteFailure("Couldn't read the local outbox", 0)
        scheduleRetry()
        return
      }
      if (next === null) continue // emptied by another tab meanwhile
      if (userId !== uid) {
        await localDb.outboxSettle(next.seq, next.claim!, {})
        return
      }
      const outcome = await attempt(next)
      if (outcome === 'ok') {
        // Removed only if nobody changed the entry since the claim.
        await localDb.outboxSettle(next.seq, next.claim!)
        touchedTables.add(next.table)
        backoffMs = BACKOFF_START_MS
        clearFailure()
      } else if (outcome !== 'permanent') {
        // Network or auth trouble: keep the entry, stop, and try again later.
        scheduleRetry()
        return
      }
    }
  } finally {
    setStatus({ syncing: false })
    void refreshPending()
  }
}

/** One pass at a time per browser: other tabs wait for the Web Lock, or in-tab callers share this promise. */
async function withLock(work: () => Promise<void>): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    await navigator.locks.request(LOCK_NAME, async () => {
      await work()
    })
    return
  }
  await work()
}

/** Sends queued writes now. Resolves when the pass ends (empty outbox or a held queue). */
export function flushNow(): Promise<void> {
  if (!userId) return Promise.resolve()
  clearRetryTimer()
  if (flushPromise) {
    rerun = true
    return flushPromise
  }
  const uid = userId
  const current: Promise<void> = withLock(() => runPass(uid))
    .catch(error => console.error('Sync pass failed:', error))
    .then(() => {
      if (flushPromise === current) flushPromise = null
      if (rerun) {
        rerun = false
        void flushNow()
      }
    })
  flushPromise = current
  return current
}

const onOnline = () => {
  backoffMs = BACKOFF_START_MS
  // A new connection starts a new count: earlier failures may have been the outage itself.
  failingSince = null
  clearStuckTimer()
  setStatus({ stuck: false })
  void flushNow()
}
const onVisible = () => {
  if (document.visibilityState === 'visible') void flushNow()
}

/** Starts sending this user's queued writes, including ones left from an earlier session. */
export function startSync(uid: string) {
  if (userId === uid) {
    void flushNow()
    return
  }
  stopSync()
  userId = uid
  window.addEventListener('online', onOnline)
  document.addEventListener('visibilitychange', onVisible)
  void refreshPending()
  void flushNow()
}

/** Stops sending (sign-out). Queued writes stay in the outbox. */
export function stopSync() {
  if (userId) {
    window.removeEventListener('online', onOnline)
    document.removeEventListener('visibilitychange', onVisible)
  }
  userId = null
  rerun = false
  clearRetryTimer()
  backoffMs = BACKOFF_START_MS
  touchedTables.clear()
  failingSince = null
  clearStuckTimer()
  setStatus({ pending: 0, syncing: false, lastError: null, stuck: false, waitingForSignIn: false })
}
