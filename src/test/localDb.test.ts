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
})
