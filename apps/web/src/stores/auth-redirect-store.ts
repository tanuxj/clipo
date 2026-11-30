import { create } from 'zustand';

interface AuthRedirectState {
  /** Where to go once a login or registration completes. Null means "the dashboard". */
  path: string | null;
  setPath: (path: string | null) => void;
}

/**
 * The login/register forms and the auth layout's guest guard both react to a new session. Without one shared
 * destination the guard's default (/dashboard) races the form's own redirect and wins, so a `?next=` page or
 * the post-signup billing step would be silently dropped.
 */
export const useAuthRedirect = create<AuthRedirectState>((set) => ({
  path: null,
  setPath: (path) => set({ path }),
}));
