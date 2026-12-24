import { Link } from 'react-router-dom';
import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function RegisterPage() {
  return (
    <PagePlaceholder
      title="Create Account"
      accessBadge="Public"
      description="New customer registration page."
      deferredNotice="Registration form submission and CSRF-protected account creation will be implemented in a later stage."
    >
      <p className="text-sm text-neutral-600">
        Already registered?{' '}
        <Link to="/login" className="font-medium text-[var(--color-brand-accent)] underline">
          Sign in
        </Link>
        .
      </p>
    </PagePlaceholder>
  );
}

export default RegisterPage;
