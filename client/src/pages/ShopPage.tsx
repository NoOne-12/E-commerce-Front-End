import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function ShopPage() {
  return (
    <PagePlaceholder
      title="Shop Catalog"
      accessBadge="Public"
      description="Browse available products, search items, and filter by category."
      deferredNotice="Catalog API integration and product listings will be added in a later storefront stage."
    />
  );
}

export default ShopPage;
