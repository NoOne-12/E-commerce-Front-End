import { createContext } from 'react';
import type {
  AuthStatus,
  AuthUserView,
  LoginInput,
  RegisterInput,
} from '../types/auth.ts';

export type AuthErrorKind =
  | 'network'
  | 'server'
  | 'unauthenticated'
  | 'superseded';

export interface AuthSessionError {
  kind: AuthErrorKind;
  code: string;
  message: string;
  status?: number;
  requestId?: string;
}

export interface AuthState {
  user: AuthUserView | null;
  accessToken: string | null;
  csrfToken: string | null;
  status: AuthStatus;
  bootstrapError: AuthSessionError | null;
  logoutError: AuthSessionError | null;
}

export interface AuthContextValue extends AuthState {
  login: (input: LoginInput) => Promise<AuthUserView>;
  register: (input: RegisterInput) => Promise<AuthUserView>;
  logout: () => Promise<void>;
  refreshSession: () => Promise<string | null>;
  clearSession: () => void;
  retryBootstrap: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | undefined>(undefined);
