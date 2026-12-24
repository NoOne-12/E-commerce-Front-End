import { PagePlaceholder } from '../components/PagePlaceholder.tsx';

export function AccountPage() {
  return (
    <PagePlaceholder
      title="My Account"
      accessBadge="Protected · Customer"
      description="Account profile, password management, and active session controls."
      deferredNotice="Authentication protection and profile data loading will be added in a later stage."
    />
  );
}

export default AccountPage;
