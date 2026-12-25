export interface AuthLoadingStateProps {
  label?: string;
}

/**
 * Accessible loading state displayed while authentication status is resolving.
 */
export function AuthLoadingState({
  label = 'Checking your session...',
}: AuthLoadingStateProps) {
  return (
    <section
      role="status"
      aria-live="polite"
      className="mx-auto max-w-md rounded-2xl bg-[var(--color-surface-muted)] p-8 text-center"
    >
      <div
        aria-hidden="true"
        className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-neutral-300 border-t-black"
      />
      <p className="mt-4 text-sm font-medium text-neutral-800">{label}</p>
    </section>
  );
}

export default AuthLoadingState;
