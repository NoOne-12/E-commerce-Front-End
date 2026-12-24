import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function CartPage() {
  return (
    <PagePlaceholder
      title="Shopping Cart"
      accessBadge="Public"
      description="Review selected items, adjust quantities, and proceed to checkout."
      deferredNotice="Guest and customer cart integration will be added in a later storefront stage."
    />
  );
}

export default CartPage;
