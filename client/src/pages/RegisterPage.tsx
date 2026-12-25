import { useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.ts';
import { ApiError } from '../services/apiClient.ts';

interface RegisterFieldErrors {
  fullName?: string;
  email?: string;
  phone?: string;
  password?: string;
  confirmPassword?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateRegisterForm(values: {
  fullName: string;
  email: string;
  phone: string;
  password: string;
  confirmPassword: string;
}): RegisterFieldErrors {
  const errors: RegisterFieldErrors = {};
  const trimmedName = values.fullName.trim();
  const trimmedEmail = values.email.trim();
  const trimmedPhone = values.phone.trim();

  if (!trimmedName) {
    errors.fullName = 'Full name is required.';
  } else if (trimmedName.length > 120) {
    errors.fullName = 'Full name must not exceed 120 characters.';
  }

  if (!trimmedEmail) {
    errors.email = 'Email address is required.';
  } else if (trimmedEmail.length > 254 || !EMAIL_PATTERN.test(trimmedEmail)) {
    errors.email = 'Enter a valid email address.';
  }

  if (trimmedPhone.length > 0 && (trimmedPhone.length < 3 || trimmedPhone.length > 32)) {
    errors.phone = 'Phone number must be between 3 and 32 characters.';
  }

  if (values.password.length < 8) {
    errors.password = 'Password must be at least 8 characters.';
  } else if (values.password.length > 128) {
    errors.password = 'Password must not exceed 128 characters.';
  }

  if (values.confirmPassword !== values.password) {
    errors.confirmPassword = 'Passwords do not match.';
  }

  return errors;
}

function extractFieldErrors(details: unknown): RegisterFieldErrors {
  if (typeof details !== 'object' || details === null) {
    return {};
  }
  const record = details as Record<string, unknown>;
  const fieldErrors: RegisterFieldErrors = {};

  if (Array.isArray(record.fullName) && typeof record.fullName[0] === 'string') {
    fieldErrors.fullName = record.fullName[0];
  }
  if (Array.isArray(record.email) && typeof record.email[0] === 'string') {
    fieldErrors.email = record.email[0];
  }
  if (Array.isArray(record.phone) && typeof record.phone[0] === 'string') {
    fieldErrors.phone = record.phone[0];
  }
  if (Array.isArray(record.password) && typeof record.password[0] === 'string') {
    fieldErrors.password = record.password[0];
  }

  return fieldErrors;
}

export function RegisterPage() {
  const { register } = useAuth();
  const location = useLocation();

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<RegisterFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const validationErrors = validateRegisterForm({
      fullName,
      email,
      phone,
      password,
      confirmPassword,
    });
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    setIsSubmitting(true);

    const trimmedPhone = phone.trim();

    try {
      await register({
        fullName: fullName.trim(),
        email: email.trim(),
        password,
        ...(trimmedPhone.length > 0 ? { phone: trimmedPhone } : {}),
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
        setFormError('Unable to create account. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <section className="mx-auto max-w-md rounded-2xl bg-[var(--color-surface-muted)] p-6 sm:p-8">
      <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
        New Customer Account
      </p>
      <h1 className="mt-2 text-2xl font-bold tracking-tight text-black sm:text-3xl">
        Create Account
      </h1>
      <p className="mt-2 text-sm text-neutral-700">
        Register to manage your orders, checkout, and profile details.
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
          <label htmlFor="register-full-name" className="block text-sm font-medium text-neutral-900">
            Full name
          </label>
          <input
            id="register-full-name"
            name="fullName"
            type="text"
            autoComplete="name"
            required
            disabled={isSubmitting}
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            aria-invalid={Boolean(fieldErrors.fullName)}
            aria-describedby={fieldErrors.fullName ? 'register-full-name-error' : undefined}
            className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            placeholder="Alex Morgan"
          />
          {fieldErrors.fullName && (
            <p id="register-full-name-error" className="mt-1.5 text-xs font-medium text-[var(--color-brand-accent)]">
              {fieldErrors.fullName}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="register-email" className="block text-sm font-medium text-neutral-900">
            Email address
          </label>
          <input
            id="register-email"
            name="email"
            type="email"
            autoComplete="email"
            required
            disabled={isSubmitting}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'register-email-error' : undefined}
            className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            placeholder="you@example.com"
          />
          {fieldErrors.email && (
            <p id="register-email-error" className="mt-1.5 text-xs font-medium text-[var(--color-brand-accent)]">
              {fieldErrors.email}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="register-phone" className="block text-sm font-medium text-neutral-900">
            Phone <span className="font-normal text-neutral-500">(optional)</span>
          </label>
          <input
            id="register-phone"
            name="phone"
            type="tel"
            autoComplete="tel"
            disabled={isSubmitting}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            aria-invalid={Boolean(fieldErrors.phone)}
            aria-describedby={fieldErrors.phone ? 'register-phone-error' : undefined}
            className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            placeholder="+1 555 010 9999"
          />
          {fieldErrors.phone && (
            <p id="register-phone-error" className="mt-1.5 text-xs font-medium text-[var(--color-brand-accent)]">
              {fieldErrors.phone}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="register-password" className="block text-sm font-medium text-neutral-900">
            Password
          </label>
          <input
            id="register-password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            disabled={isSubmitting}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={Boolean(fieldErrors.password)}
            aria-describedby={fieldErrors.password ? 'register-password-error' : undefined}
            className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            placeholder="At least 8 characters"
          />
          {fieldErrors.password && (
            <p id="register-password-error" className="mt-1.5 text-xs font-medium text-[var(--color-brand-accent)]">
              {fieldErrors.password}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="register-confirm-password" className="block text-sm font-medium text-neutral-900">
            Confirm password
          </label>
          <input
            id="register-confirm-password"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            required
            disabled={isSubmitting}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            aria-invalid={Boolean(fieldErrors.confirmPassword)}
            aria-describedby={fieldErrors.confirmPassword ? 'register-confirm-password-error' : undefined}
            className="mt-1.5 w-full rounded-xl border border-neutral-300 bg-white px-3.5 py-2.5 text-sm text-black placeholder:text-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60"
            placeholder="Re-enter your password"
          />
          {fieldErrors.confirmPassword && (
            <p
              id="register-confirm-password-error"
              className="mt-1.5 text-xs font-medium text-[var(--color-brand-accent)]"
            >
              {fieldErrors.confirmPassword}
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={isSubmitting}
          className="w-full rounded-full bg-black px-5 py-2.5 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] disabled:cursor-not-allowed disabled:opacity-60 transition-colors"
        >
          {isSubmitting ? 'Creating account...' : 'Create Account'}
        </button>
      </form>

      <p className="mt-6 text-center text-sm text-neutral-700">
        Already registered?{' '}
        <Link
          to="/login"
          state={location.state}
          className="font-medium text-[var(--color-brand-accent)] underline"
        >
          Sign in
        </Link>
        .
      </p>
    </section>
  );
}

export default RegisterPage;
