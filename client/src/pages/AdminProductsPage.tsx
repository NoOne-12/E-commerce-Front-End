import { Link } from 'react-router-dom';
import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function AdminProductsPage() {
  return (
    <PagePlaceholder
      title="Admin · Products"
      accessBadge="Protected · Admin"
      description="Create, update, and manage catalog products."
      deferredNotice="ADMIN authorization and catalog management endpoints will be integrated in a later stage."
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

export default AdminProductsPage;
