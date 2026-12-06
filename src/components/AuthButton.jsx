import { SignInButton, UserButton } from '@clerk/clerk-react';
import { useAppUser } from '../logic/authContext';

/**
 * Renders Clerk account controls when Clerk is configured, or a Local Mode indicator otherwise.
 */
export default function AuthButton() {
  const { user, clerkEnabled } = useAppUser();

  if (!clerkEnabled) {
    return (
      <div
        className="text-on-surface-variant/70 p-2 rounded-full flex items-center justify-center cursor-default"
        title="Local Mode (add VITE_CLERK_PUBLISHABLE_KEY in .env.local to enable Clerk login)"
      >
        <span className="material-symbols-outlined text-[20px]">offline_pin</span>
      </div>
    );
  }

  if (user) {
    return (
      <div className="flex items-center justify-center p-2">
        <UserButton afterSignOutUrl="/" />
      </div>
    );
  }

  return (
    <SignInButton mode="modal">
      <button
        className="text-on-surface-variant hover:bg-white/10 transition-all p-2 rounded-full flex items-center justify-center"
        title="Login with Clerk"
      >
        <span className="material-symbols-outlined text-[20px]">login</span>
      </button>
    </SignInButton>
  );
}
