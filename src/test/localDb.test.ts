import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as localDb from '../lib/localDb'

const row = (id: string, user_id: string, extra: Record<string, unknown> = {}) => ({ id, user_id, ...extra })

describe('localDb', () => {
  beforeEach(async () => {
    await localDb.clearAll()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns only the requested user rows from getAll', async () => {
    await localDb.putMany('todos', [row('a', 'u1'), row('b', 'u2')])
    expect(await localDb.getAll('todos', 'u1')).toEqual([row('a', 'u1')])
    expect(await localDb.getAll('todos', 'nobody')).toEqual([])
  })

  it('put overwrites a row with the same id', async () => {
    await localDb.put('todos', row('a', 'u1', { title: 'old' }))
    await localDb.put('todos', row('a', 'u1', { title: 'new' }))
    expect(await localDb.getAll('todos', 'u1')).toEqual([row('a', 'u1', { title: 'new' })])
  })

  it('replaceAll swaps one user rows and leaves other users alone', async () => {
    await localDb.putMany('todos', [row('a', 'u1'), row('b', 'u1'), row('c', 'u2')])
    await localDb.replaceAll('todos', 'u1', [row('d', 'u1')])
    expect(await localDb.getAll('todos', 'u1')).toEqual([row('d', 'u1')])
    expect(await localDb.getAll('todos', 'u2')).toEqual([row('c', 'u2')])
  })

  it('replaceAll with no rows empties that user', async () => {
    await localDb.put('todos', row('a', 'u1'))
    await localDb.replaceAll('todos', 'u1', [])
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
  })

  it('replaceAll is transactional: a failing write keeps the old rows', async () => {
    await localDb.putMany('todos', [row('a', 'u1'), row('b', 'u1')])
    // A row without an id makes put() throw mid-transaction, which must roll back the deletes.
    await localDb.replaceAll('todos', 'u1', [row('c', 'u1'), { user_id: 'u1' } as never])
    expect((await localDb.getAll<{ id: string }>('todos', 'u1')).map(r => r.id).sort()).toEqual(['a', 'b'])
  })

  it('remove deletes one row', async () => {
    await localDb.putMany('todos', [row('a', 'u1'), row('b', 'u1')])
    await localDb.remove('todos', 'a')
    expect(await localDb.getAll('todos', 'u1')).toEqual([row('b', 'u1')])
  })

  it('stores meta values', async () => {
    expect(await localDb.getMeta('k')).toBeUndefined()
    await localDb.setMeta('k', { n: 1 })
    expect(await localDb.getMeta('k')).toEqual({ n: 1 })
  })

  it('clearAll empties every store including meta', async () => {
    await localDb.put('todos', row('a', 'u1'))
    await localDb.put('subjects', row('s', 'u1'))
    await localDb.setMeta('k', 1)
    await localDb.clearAll()
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
    expect(await localDb.getAll('subjects', 'u1')).toEqual([])
    expect(await localDb.getMeta('k')).toBeUndefined()
  })

  it('skips writes whose generation is stale after clearAll', async () => {
    const gen = localDb.getGeneration()
    await localDb.clearAll()
    expect(localDb.getGeneration()).toBe(gen + 1)
    await localDb.put('todos', row('a', 'u1'), gen)
    await localDb.putMany('todos', [row('b', 'u1')], gen)
    await localDb.replaceAll('todos', 'u1', [row('c', 'u1')], gen)
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
    await localDb.put('todos', row('d', 'u1'), localDb.getGeneration())
    expect(await localDb.getAll('todos', 'u1')).toEqual([row('d', 'u1')])
  })

  it('skips a write started before clearAll even while the database is still opening', async () => {
    await localDb.closeDb()
    const gen = localDb.getGeneration()
    const write = localDb.put('todos', row('a', 'u1'), gen)
    await localDb.clearAll()
    await write
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
  })

  it('reopens the connection after the database was deleted or upgraded elsewhere', async () => {
    await localDb.put('todos', row('a', 'u1'))
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('muffin-time')
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error)
    })
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
    await localDb.put('todos', row('b', 'u1'))
    expect(await localDb.getAll('todos', 'u1')).toEqual([row('b', 'u1')])
  })

  it('does not throw for an unknown table', async () => {
    expect(await localDb.getAll('nope', 'u1')).toEqual([])
    await expect(localDb.put('nope', row('a', 'u1'))).resolves.toBeUndefined()
    await expect(localDb.remove('nope', 'a')).resolves.toBeUndefined()
  })

  it('degrades to empty results when IndexedDB is unavailable', async () => {
    await localDb.closeDb()
    vi.stubGlobal('indexedDB', undefined)
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
    await expect(localDb.put('todos', row('a', 'u1'))).resolves.toBeUndefined()
    await expect(localDb.replaceAll('todos', 'u1', [row('a', 'u1')])).resolves.toBeUndefined()
    await expect(localDb.clearAll()).resolves.toBeUndefined()
    expect(await localDb.getMeta('k')).toBeUndefined()
  })

  it('degrades to empty results when opening the database throws', async () => {
    await localDb.closeDb()
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('blocked by browser settings')
      },
    })
    expect(await localDb.getAll('todos', 'u1')).toEqual([])
    await expect(localDb.putMany('todos', [row('a', 'u1')])).resolves.toBeUndefined()
  })

  describe('outbox', () => {
    const entry = (user_id: string, table: string, row_id: string) => ({
      user_id,
      table,
      op: 'insert' as const,
      row_id,
      payload: { id: row_id },
      created_at: '2026-01-01T00:00:00Z',
      attempts: 0,
    })
    const add = (user: string, table: string, id: string) =>
      localDb.outboxApply(user, () => ({ add: entry(user, table, id) }))

    beforeEach(async () => {
      await localDb.clearOutbox()
    })

    it('lists one user entries in the order they were added, with increasing seq', async () => {
      const first = await add('u1', 'todos', 'a')
      await add('u2', 'todos', 'x')
      const second = await add('u1', 'events', 'b')
      expect(second).toBeGreaterThan(first!)
      expect((await localDb.outboxList('u1')).map(e => e.row_id)).toEqual(['a', 'b'])
      expect((await localDb.outboxList('u2')).map(e => e.row_id)).toEqual(['x'])
    })

    it('counts per user and per table', async () => {
      await add('u1', 'todos', 'a')
      await add('u1', 'events', 'b')
      await add('u2', 'todos', 'x')
      expect(await localDb.outboxCount('u1')).toBe(2)
      expect(await localDb.outboxCount('u1', 'todos')).toBe(1)
      expect(await localDb.outboxCount('nobody')).toBe(0)
    })

    it('updates, removes and removes by row', async () => {
      const seq = (await add('u1', 'todos', 'a'))!
      await add('u1', 'todos', 'a')
      await add('u1', 'todos', 'b')
      await localDb.outboxUpdate(seq, { attempts: 2, last_error: 'x' })
      expect((await localDb.outboxList('u1'))[0]).toMatchObject({ attempts: 2, last_error: 'x', row_id: 'a' })
      await localDb.outboxUpdate(9999, { attempts: 1 })
      await localDb.outboxRemove(seq)
      expect(await localDb.outboxCount('u1')).toBe(2)
      await localDb.outboxRemoveForRow('u1', 'todos', 'a')
      expect((await localDb.outboxList('u1')).map(e => e.row_id)).toEqual(['b'])
    })

    it('applies a plan atomically and reports an unchanged plan as null', async () => {
      await add('u1', 'todos', 'a')
      expect(await localDb.outboxApply('u1', () => ({}))).toBeNull()
      await localDb.outboxApply('u1', entries => ({ remove: entries.map(e => e.seq) }))
      expect(await localDb.outboxCount('u1')).toBe(0)
    })

    it('claims the oldest entry of a user, and settles only while the claim holds', async () => {
      await add('u2', 'todos', 'x')
      await add('u1', 'todos', 'a')
      await add('u1', 'todos', 'b')
      expect(await localDb.outboxClaimHead('nobody')).toBeNull()
      const claimed = (await localDb.outboxClaimHead('u1', 1234))!
      expect(claimed).toMatchObject({ row_id: 'a', sending_at: 1234, claim: expect.any(String) })
      expect((await localDb.outboxList('u1'))[0]).toEqual(claimed)

      // A wrong token changes nothing.
      await localDb.outboxSettle(claimed.seq, 'other')
      await localDb.outboxSettle(claimed.seq, 'other', { attempts: 5 })
      expect((await localDb.outboxList('u1'))[0]).toEqual(claimed)

      // Changes release the claim.
      await localDb.outboxSettle(claimed.seq, claimed.claim!, { attempts: 1, last_error: 'busy' })
      const released = (await localDb.outboxList('u1'))[0]
      expect(released).toMatchObject({ row_id: 'a', attempts: 1, last_error: 'busy' })
      expect(released.sending_at).toBeUndefined()
      expect(released.claim).toBeUndefined()

      // No changes: the entry is removed.
      const again = (await localDb.outboxClaimHead('u1'))!
      await localDb.outboxSettle(again.seq, again.claim!)
      expect((await localDb.outboxList('u1')).map(e => e.row_id)).toEqual(['b'])
    })

    it('reports pending entries per table, and none when there is no database at all', async () => {
      await add('u1', 'todos', 'a')
      expect(await localDb.outboxHasPending('u1', 'todos')).toBe(true)
      expect(await localDb.outboxHasPending('u1', 'events')).toBe(false)
      expect(await localDb.outboxHasPending('u2', 'todos')).toBe(false)
      await localDb.closeDb()
      vi.stubGlobal('indexedDB', undefined)
      // Nothing can be queued without a database, so the network stays the source of truth.
      expect(await localDb.outboxHasPending('u1', 'events')).toBe(false)
    })

    it('clearAll keeps the outbox; clearOutbox empties one user or all', async () => {
      await add('u1', 'todos', 'a')
      await add('u2', 'todos', 'x')
      await localDb.put('todos', row('a', 'u1'))
      await localDb.clearAll()
      expect(await localDb.getAll('todos', 'u1')).toEqual([])
      expect(await localDb.outboxCount('u1')).toBe(1)
      await localDb.clearOutbox('u1')
      expect(await localDb.outboxCount('u1')).toBe(0)
      expect(await localDb.outboxCount('u2')).toBe(1)
      await localDb.clearOutbox()
      expect(await localDb.outboxCount('u2')).toBe(0)
    })

    it('degrades to empty results when IndexedDB is unavailable', async () => {
      await localDb.closeDb()
      vi.stubGlobal('indexedDB', undefined)
      expect(await localDb.outboxList('u1')).toEqual([])
      expect(await localDb.outboxApply('u1', () => ({ add: entry('u1', 'todos', 'a') }))).toBeUndefined()
      await expect(localDb.clearOutbox()).resolves.toBeUndefined()
    })

    it('upgrades a version 1 database keeping its stores and data', async () => {
      await localDb.closeDb()
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase('muffin-time')
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
      // A database as stage 2 created it: version 1, no outbox store.
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('muffin-time', 1)
        request.onupgradeneeded = () => {
          const db = request.result
          for (const name of localDb.LOCAL_TABLES)
            db.createObjectStore(name, { keyPath: 'id' }).createIndex('user_id', 'user_id')
          db.createObjectStore('meta')
        }
        request.onsuccess = () => {
          const db = request.result
          const tx = db.transaction(['todos', 'meta'], 'readwrite')
          tx.objectStore('todos').put(row('old', 'u1'))
          tx.objectStore('meta').put('v', 'k')
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onerror = () => reject(tx.error)
        }
        request.onerror = () => reject(request.error)
      })

      expect(await localDb.getAll('todos', 'u1')).toEqual([row('old', 'u1')])
      expect(await localDb.getMeta('k')).toBe('v')
      expect(await add('u1', 'todos', 'a')).toEqual(expect.any(Number))
      expect(await localDb.outboxCount('u1')).toBe(1)
    })
  })
})
