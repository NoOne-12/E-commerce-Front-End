import { Link } from 'react-router-dom';
import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function LoginPage() {
  return (
    <PagePlaceholder
      title="Log In"
      accessBadge="Public"
      description="Customer and administrator sign-in page."
      deferredNotice="Authentication form submission and session handling will be implemented in a later stage."
    >
      <p className="text-sm text-neutral-600">
        Need an account?{' '}
        <Link to="/register" className="font-medium text-[var(--color-brand-accent)] underline">
          Create one here
        </Link>
        .
      </p>
    </PagePlaceholder>
  );
}

export default LoginPage;
