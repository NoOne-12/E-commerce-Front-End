import type {
  AuthResponseData,
  CsrfResponseData,
  CurrentUserResponseData,
  LoginInput,
  LogoutResponseData,
  RefreshResponseData,
  RegisterInput,
} from '../types/auth.ts';
import { apiClient } from './apiClient.ts';

export function getAuthCsrf(signal?: AbortSignal): Promise<CsrfResponseData> {
  return apiClient.get<CsrfResponseData>('/auth/csrf', {
    includeAuth: false,
    includeCsrf: false,
    skipAuthRefresh: true,
    signal,
  });
}

export function login(input: LoginInput, signal?: AbortSignal): Promise<AuthResponseData> {
  return apiClient.post<AuthResponseData>('/auth/login', input, {
    includeAuth: false,
    includeCsrf: true,
    skipAuthRefresh: true,
    signal,
  });
}

export function register(input: RegisterInput, signal?: AbortSignal): Promise<AuthResponseData> {
  return apiClient.post<AuthResponseData>('/auth/register', input, {
    includeAuth: false,
    includeCsrf: true,
    skipAuthRefresh: true,
    signal,
  });
}

export function refreshAuth(signal?: AbortSignal): Promise<RefreshResponseData> {
  return apiClient.post<RefreshResponseData>('/auth/refresh', undefined, {
    includeAuth: false,
    includeCsrf: true,
    skipAuthRefresh: true,
    signal,
  });
}

export function logoutAuth(signal?: AbortSignal): Promise<LogoutResponseData> {
  return apiClient.post<LogoutResponseData>('/auth/logout', undefined, {
    includeAuth: false,
    includeCsrf: true,
    skipAuthRefresh: true,
    signal,
  });
}

export function getCurrentUser(signal?: AbortSignal): Promise<CurrentUserResponseData> {
  return apiClient.get<CurrentUserResponseData>('/auth/me', {
    includeAuth: true,
    includeCsrf: false,
    skipAuthRefresh: true,
    signal,
  });
}
