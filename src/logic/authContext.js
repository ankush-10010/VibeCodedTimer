import { createContext, useContext } from 'react';

export const GUEST_AUTH_STATE = Object.freeze({
  user: null,
  isLoaded: true,
  isSignedIn: false,
  clerkEnabled: false,
});

export const AuthStateContext = createContext(GUEST_AUTH_STATE);

/**
 * Returns the active user state from Clerk when configured, or a ready guest state in offline/local mode.
 */
export function useAppUser() {
  return useContext(AuthStateContext);
}
