import { Link } from 'react-router-dom';
import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function AdminDashboardPage() {
  return (
    <PagePlaceholder
      title="Admin Dashboard"
      accessBadge="Protected · Admin"
      description="Administrative overview for catalog, customer orders, and stock levels."
      deferredNotice="Authentication and ADMIN role authorization will be added in a later stage."
    >
      <div className="flex flex-wrap gap-2">
        <Link
          to="/admin/products"
          className="rounded-lg border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
        >
          Products
        </Link>
        <Link
          to="/admin/orders"
          className="rounded-lg border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
        >
          Orders
        </Link>
        <Link
          to="/admin/inventory"
          className="rounded-lg border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
        >
          Inventory
        </Link>
      </div>
    </PagePlaceholder>
  );
}

export default AdminDashboardPage;
