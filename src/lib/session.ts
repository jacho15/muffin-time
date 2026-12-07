import { supabase } from './supabase'

/** True when the Supabase client holds a valid session for this user. Without one,
 *  requests go out with the anon key and RLS returns empty lists with no error,
 *  which must never be mistaken for "the user has no data". The fetch itself
 *  reads the session the same way, so this adds no extra network call. */
export async function isSignedInAs(userId: string): Promise<boolean> {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession()
    return session?.user.id === userId
  } catch {
    return false
  }
}
