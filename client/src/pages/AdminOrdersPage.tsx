import { Link } from 'react-router-dom';
import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function AdminOrdersPage() {
  return (
    <PagePlaceholder
      title="Admin · Orders"
      accessBadge="Protected · Admin"
      description="Review and transition customer order lifecycle states."
      deferredNotice="ADMIN authorization and order management endpoints will be integrated in a later stage."
    >
      <Link
        to="/admin"
        className="text-sm font-medium text-[var(--color-brand-accent)] underline"
      >
        &larr; Back to Admin Dashboard
      </Link>
    </PagePlaceholder>
  );
}

export default AdminOrdersPage;
