import type { Subsection, SubsectionInsert } from '../types/database'
import { useAuth } from './useAuth'
import { detachSubsectionSessions } from './localCascade'
import { useSupabaseTable, type MutationOpts } from './useSupabaseTable'

export function useSubsections() {
  const { user, isGuest } = useAuth()
  const {
    rows: subsections,
    loading,
    refetch,
    create,
    update,
    remove,
  } = useSupabaseTable<Subsection, SubsectionInsert>('subsections', 'created_at')

  // The server clears the subsection on its sessions (on delete set null): do the same locally,
  // queued writes included, before the delete is queued.
  const deleteSubsection = async (id: string, opts?: MutationOpts) => {
    if (!isGuest && !user) throw new Error('Not signed in')
    await detachSubsectionSessions(isGuest ? null : user!.id, id)
    await remove(id, opts)
  }

  return {
    subsections,
    loading,
    createSubsection: create,
    updateSubsection: update,
    deleteSubsection,
    refetch,
  }
}
