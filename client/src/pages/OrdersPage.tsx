import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function OrdersPage() {
  return (
    <PagePlaceholder
      title="My Orders"
      accessBadge="Protected · Customer"
      description="View past orders, payment status, and fulfillment details."
      deferredNotice="Authentication protection and order history integration will be added in a later stage."
    />
  );
}

export default OrdersPage;
