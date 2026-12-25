import { useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.ts';
import { ApiError } from '../services/apiClient.ts';

interface LoginFieldErrors {
  email?: string;
  password?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateLoginForm(email: string, password: string): LoginFieldErrors {
  const errors: LoginFieldErrors = {};
  const trimmedEmail = email.trim();

  if (!trimmedEmail) {
    errors.email = 'Email address is required.';
  } else if (trimmedEmail.length > 254 || !EMAIL_PATTERN.test(trimmedEmail)) {
    errors.email = 'Enter a valid email address.';
  }

  if (password.length < 1) {
    errors.password = 'Password is required.';
  } else if (password.length > 128) {
    errors.password = 'Password must not exceed 128 characters.';
  }

  return errors;
}

function extractFieldErrors(details: unknown): LoginFieldErrors {
  if (typeof details !== 'object' || details === null) {
    return {};
  }
  const record = details as Record<string, unknown>;
  const fieldErrors: LoginFieldErrors = {};

  if (Array.isArray(record.email) && typeof record.email[0] === 'string') {
    fieldErrors.email = record.email[0];
  }
  if (Array.isArray(record.password) && typeof record.password[0] === 'string') {
    fieldErrors.password = record.password[0];
  }

  return fieldErrors;
}

export function LoginPage() {
  const { login } = useAuth();
  const location = useLocation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<LoginFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const validationErrors = validateLoginForm(email, password);
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);

    try {
      await login({
        email: email.trim(),
        password,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'VALIDATION_ERROR') {
          setFieldErrors(extractFieldErrors(err.details));
        }
        setFormError(err.message);
      } else if (err instanceof Error) {
        setFormError(err.message);
      } else {
        setFormError('Unable to sign in. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <section className="mx-auto max-w-md rounded-2xl bg-[var(--color-surface-muted)] p-6 sm:p-8">
      <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
        Customer &amp; Admin Access
      </p>
      <h1 className="mt-2 text-2xl font-bold tracking-tight text-black sm:text-3xl">
        Sign In
      </h1>
      <p className="mt-2 text-sm text-neutral-700">
        Access your account, order history, and saved details.
      </p>

      {formError && (
        <div
          role="alert"
          aria-live="assertive"
          className="mt-5 rounded-xl border border-[var(--color-brand-accent)] bg-white px-4 py-3 text-sm text-[var(--color-brand-accent)]"
        >
          {formError}
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="mt-6 space-y-4">
        <div>
          <label htmlFor="login-email" className="block text-sm font-medium text-neutral-900">
            Email address
          </label>
          <input
            id="login-email"
            name="email"
            type="email"
            autoComplete="email"
            required
            disabled={isSubmitting}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'login-email-error' : undefined}
            className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            placeholder="you@example.com"
          />
          {fieldErrors.email && (
            <p id="login-email-error" className="mt-1.5 text-xs font-medium text-[var(--color-brand-accent)]">
              {fieldErrors.email}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="login-password" className="block text-sm font-medium text-neutral-900">
            Password
          </label>
          <input
            id="login-password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            disabled={isSubmitting}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={Boolean(fieldErrors.password)}
            aria-describedby={fieldErrors.password ? 'login-password-error' : undefined}
            className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            placeholder="Enter your password"
          />
          {fieldErrors.password && (
            <p id="login-password-error" className="mt-1.5 text-xs font-medium text-[var(--color-brand-accent)]">
              {fieldErrors.password}
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={isSubmitting}
          className="w-full rounded-full bg-black px-5 py-2.5 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60 transition-colors"
        >
          {isSubmitting ? 'Signing in...' : 'Sign In'}
        </button>
      </form>

      <p className="mt-6 text-center text-sm text-neutral-700">
        Need an account?{' '}
        <Link
          to="/register"
          state={location.state}
          className="font-medium text-[var(--color-brand-accent)] underline"
        >
          Create one here
        </Link>
        .
      </p>
    </section>
  );
}

export default LoginPage;
