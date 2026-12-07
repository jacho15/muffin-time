import type { Subject, SubjectInsert } from '../types/database'
import { useAuth } from './useAuth'
import { dropSubjectChildren } from './localCascade'
import { useSupabaseTable, type MutationOpts } from './useSupabaseTable'

export function useSubjects() {
  const { user, isGuest } = useAuth()
  const {
    rows: subjects,
    loading,
    refetch,
    create,
    update,
    remove,
  } = useSupabaseTable<Subject, SubjectInsert>('subjects', 'created_at')

  // The server deletes a subject's subsections and focus sessions with it (on delete cascade),
  // so do the same locally, queued writes included. This goes first: a queued write for a
  // child of a subject that never reached the server would fail once the subject is gone.
  const deleteSubject = async (id: string, opts?: MutationOpts) => {
    if (!isGuest && !user) throw new Error('Not signed in')
    await dropSubjectChildren(isGuest ? null : user!.id, id)
    await remove(id, opts)
  }

  return {
    subjects,
    loading,
    createSubject: create,
    updateSubject: update,
    deleteSubject,
    refetch,
  }
}
