import { Link } from 'react-router-dom';
import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function AdminInventoryPage() {
  return (
    <PagePlaceholder
      title="Admin · Inventory"
      accessBadge="Protected · Admin"
      description="Inspect stock counts, reservations, and inventory adjustments."
      deferredNotice="ADMIN authorization and inventory endpoints will be integrated in a later stage."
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

export default AdminInventoryPage;
