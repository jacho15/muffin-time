import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  isGuest: false,
  status: { pending: 0, syncing: false, lastError: null as string | null, stuck: false, waitingForSignIn: false },
  listeners: new Set<() => void>(),
  flushNow: vi.fn(),
}))

vi.mock('../lib/syncEngine', () => ({
  startSync: vi.fn(),
  stopSync: vi.fn(),
  getStatus: () => mocks.status,
  subscribe: (listener: () => void) => {
    mocks.listeners.add(listener)
    return () => mocks.listeners.delete(listener)
  },
  flushNow: mocks.flushNow,
}))
vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'u1' }, isGuest: mocks.isGuest }),
}))

import SyncStatus from '../components/layout/SyncStatus'

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  window.dispatchEvent(new Event(online ? 'online' : 'offline'))
}
async function setStatus(patch: Partial<typeof mocks.status>) {
  mocks.status = { ...mocks.status, ...patch }
  await act(async () => mocks.listeners.forEach(l => l()))
}

describe('SyncStatus', () => {
  beforeEach(() => {
    mocks.isGuest = false
    mocks.status = { pending: 0, syncing: false, lastError: null, stuck: false, waitingForSignIn: false }
    mocks.flushNow.mockReset()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps an empty polite live region and shows nothing when online with nothing pending', () => {
    render(<SyncStatus />)
    const region = screen.getByRole('status')
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toBeEmptyDOMElement()
  })

  it('says Offline, with the number of waiting changes when there are any', async () => {
    render(<SyncStatus />)
    await act(async () => setOnline(false))
    expect(screen.getByRole('status')).toHaveTextContent(/^Offline$/)
    await setStatus({ pending: 1 })
    expect(screen.getByRole('status')).toHaveTextContent('Offline · 1 change waiting')
    await setStatus({ pending: 3 })
    expect(screen.getByRole('status')).toHaveTextContent('Offline · 3 changes waiting')
  })

  it('says Syncing N changes while online and sending', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 2, syncing: true })
    expect(screen.getByRole('status')).toHaveTextContent('Syncing 2 changes…')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('goes away when the changes are sent and when the browser comes back online', async () => {
    render(<SyncStatus />)
    await act(async () => setOnline(false))
    await setStatus({ pending: 2 })
    await act(async () => setOnline(true))
    expect(screen.getByRole('status')).toHaveTextContent('Syncing 2 changes…')
    await setStatus({ pending: 0, syncing: false })
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('shows a warning with a Retry button that sends now when sending is stuck', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 2, lastError: 'Server error', stuck: true })
    expect(screen.getByRole('status')).toHaveTextContent('Sync problem · 2 changes waiting')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mocks.flushNow).toHaveBeenCalledTimes(1)
  })

  it('keeps the Retry button outside the live region, which holds text only', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 1, lastError: 'Server error', stuck: true })
    const region = screen.getByRole('status')
    expect(region).toHaveTextContent(/^Sync problem · 1 change waiting$/)
    expect(region.contains(screen.getByRole('button', { name: 'Retry' }))).toBe(false)
  })

  it('a failed try that is not stuck yet (a retry after reconnecting) still says Syncing, with no Retry', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 2, lastError: 'Failed to fetch', stuck: false })
    expect(screen.getByRole('status')).toHaveTextContent('Syncing 2 changes…')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('says Waiting to sign in while the queue waits for a session, with no Retry', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 1, lastError: 'Waiting for sign-in', waitingForSignIn: true })
    expect(screen.getByRole('status')).toHaveTextContent('Waiting to sign in… · 1 change waiting')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shows no stale problem once nothing is pending', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 1, stuck: true })
    expect(screen.getByRole('status')).toHaveTextContent('Sync problem')
    await setStatus({ pending: 0 })
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('says Offline instead of a problem when the browser is offline', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 1, stuck: true })
    await act(async () => setOnline(false))
    expect(screen.getByRole('status')).toHaveTextContent(/^Offline · 1 change waiting$/)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('disables Retry while a send is running', async () => {
    render(<SyncStatus />)
    await setStatus({ pending: 1, lastError: 'Server error', stuck: true, syncing: true })
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
  })

  it('shows nothing for a guest', async () => {
    mocks.isGuest = true
    render(<SyncStatus />)
    await act(async () => setOnline(false))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })
})
