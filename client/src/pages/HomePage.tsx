import { Link } from 'react-router-dom';

const QUICK_LINKS = [
  {
    to: '/shop',
    title: 'Shop Catalog',
    description: 'Browse products, categories, and availability.',
  },
  {
    to: '/account',
    title: 'Customer Account',
    description: 'Manage your profile, password, and active session.',
  },
  {
    to: '/orders',
    title: 'Order History',
    description: 'Track recent purchases and order statuses.',
  },
  {
    to: '/admin',
    title: 'Admin Console',
    description: 'Manage products, orders, and inventory levels.',
  },
];

export function HomePage() {
  return (
    <div className="space-y-10">
      <section className="rounded-2xl bg-[var(--color-surface-muted)] px-6 py-12 sm:px-12 sm:py-16">
        <div className="max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-brand-accent)]">
            Storefront Foundation
          </p>
          <h1 className="mt-3 text-3xl font-bold tracking-tight text-black sm:text-4xl">
            Everyday essentials, curated for modern shopping.
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-neutral-700 sm:text-base">
            Explore our catalog, manage your cart, and track orders through a unified
            customer and admin experience.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link
              to="/shop"
              className="rounded-full bg-black px-6 py-2.5 text-sm font-medium text-white hover:bg-[var(--color-brand-accent)] transition-colors"
            >
              Shop Now
            </Link>
            <Link
              to="/login"
              className="rounded-full border border-neutral-300 bg-white px-6 py-2.5 text-sm font-medium text-neutral-900 hover:border-black transition-colors"
            >
              Sign In
            </Link>
          </div>
        </div>
      </section>

      <section aria-labelledby="explore-routes-heading">
        <h2 id="explore-routes-heading" className="text-lg font-bold tracking-tight text-black">
          Explore Sections
        </h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {QUICK_LINKS.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className="group rounded-2xl bg-[var(--color-surface-muted)] p-5 transition-colors hover:bg-[var(--color-surface-subtle)]"
            >
              <h3 className="text-base font-semibold text-black group-hover:text-[var(--color-brand-accent)] transition-colors">
                {item.title}
              </h3>
              <p className="mt-1.5 text-sm text-neutral-600">{item.description}</p>
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}

export default HomePage;
