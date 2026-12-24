export type UserRole = 'CUSTOMER' | 'ADMIN';

export type UserStatus = 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthUserView {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  role: UserRole;
  status: UserStatus;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface RegisterInput {
  email: string;
  password: string;
  fullName: string;
  phone?: string;
}

export interface CsrfResponseData {
  csrfToken: string;
}

export interface AuthResponseData {
  user: AuthUserView;
  accessToken: string;
  csrfToken: string;
}

export interface RefreshResponseData {
  accessToken: string;
  csrfToken: string;
}

export interface CurrentUserResponseData {
  user: AuthUserView;
}

export interface LogoutResponseData {
  loggedOut: boolean;
}
