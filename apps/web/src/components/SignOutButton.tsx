import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { useSession } from '../session.tsx';

/**
 * Sign out, and say so only when the server confirmed it. If the request fails
 * the session may still be live, so the person is told and can try again
 * instead of walking away from a shared computer still signed in.
 */
export function SignOutButton({
  label = 'Sign out',
  className = 'btn btn--secondary',
  goHome = true,
}: {
  label?: string;
  className?: string;
  goHome?: boolean;
}) {
  const { signOut } = useSession();
  const navigate = useNavigate();
  const mutation = useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      if (goHome) await navigate('/sign-in', { replace: true });
    },
  });
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={mutation.isPending}
        onClick={() => {
          mutation.mutate();
        }}
      >
        {mutation.isPending ? 'Signing out…' : label}
      </button>
      {mutation.isError ? (
        <p className="notice notice--error" role="alert">
          Sign-out did not finish, so you may still be signed in. Check your connection and try again.
        </p>
      ) : null}
    </>
  );
}
