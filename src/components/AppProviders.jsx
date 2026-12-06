import { ClerkProvider, useAuth, useUser } from '@clerk/clerk-react';
import { ConvexProvider, ConvexReactClient } from 'convex/react';
import { ConvexProviderWithClerk } from 'convex/react-clerk';
import { AuthStateContext, GUEST_AUTH_STATE } from '../logic/authContext';

const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
const CONVEX_URL = import.meta.env.VITE_CONVEX_URL || 'https://placeholder-convex-url.convex.cloud';
const convex = new ConvexReactClient(CONVEX_URL);

function ClerkAuthBridge({ children }) {
  const { user, isLoaded, isSignedIn } = useUser();
  return (
    <AuthStateContext.Provider
      value={{
        user: user ?? null,
        isLoaded,
        isSignedIn: Boolean(isSignedIn),
        clerkEnabled: true,
      }}
    >
      {children}
    </AuthStateContext.Provider>
  );
}

/**
 * Provides Convex and optional Clerk authentication context without crashing when Clerk env keys are absent.
 */
export default function AppProviders({ children }) {
  if (!PUBLISHABLE_KEY) {
    return (
      <ConvexProvider client={convex}>
        <AuthStateContext.Provider value={GUEST_AUTH_STATE}>
          {children}
        </AuthStateContext.Provider>
      </ConvexProvider>
    );
  }

  return (
    <ClerkProvider publishableKey={PUBLISHABLE_KEY}>
      <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
        <ClerkAuthBridge>{children}</ClerkAuthBridge>
      </ConvexProviderWithClerk>
    </ClerkProvider>
  );
}
