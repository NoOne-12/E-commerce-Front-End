import {
  ApiError,
  type ApiClientAuthHooks,
  type ApiErrorResponse,
  type ApiRequestOptions,
  type ApiSuccessResponse,
  type ApiSuccessResult,
  type QueryParamValue,
} from '../types/api.ts';

const DEFAULT_API_BASE_URL = '/api/v1';
const DEFAULT_TIMEOUT_MS = 15_000;

let registeredAuthHooks: ApiClientAuthHooks = {};

/**
 * Registers in-memory auth and CSRF token hooks for authenticated requests.
 */
export function registerAuthHooks(hooks: ApiClientAuthHooks): void {
  registeredAuthHooks = hooks;
}

export function getApiBaseUrl(): string {
  const configured = import.meta.env.VITE_API_BASE_URL ?? DEFAULT_API_BASE_URL;
  const trimmed = configured.trim().replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : DEFAULT_API_BASE_URL;
}

export function buildApiUrl(
  path: string,
  query?: Record<string, QueryParamValue>,
  baseUrl: string = getApiBaseUrl(),
): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  let normalizedPath = path.startsWith('/') ? path : `/${path}`;

  // Prevent accidental /api/v1/api/v1 duplication when callers include the prefix.
  if (
    normalizedBase.endsWith('/api/v1') &&
    (normalizedPath === '/api/v1' || normalizedPath.startsWith('/api/v1/'))
  ) {
    normalizedPath = normalizedPath.slice('/api/v1'.length) || '/';
  }

  const target = `${normalizedBase}${normalizedPath === '/' && normalizedBase ? '' : normalizedPath}`;
  if (!query) {
    return target;
  }

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.set(key, String(value));
    }
  }

  const queryString = params.toString();
  return queryString ? `${target}?${queryString}` : target;
}

function isErrorPayload(value: unknown): value is ApiErrorResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'success' in value &&
    (value as { success?: unknown }).success === false
  );
}

function isSuccessPayload<T>(value: unknown): value is ApiSuccessResponse<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'success' in value &&
    (value as { success?: unknown }).success === true &&
    'data' in value
  );
}

interface TokenOverrides {
  accessToken?: string | null;
  forceAuthOverride?: boolean;
  refreshCsrf?: boolean;
}

function resolveAttempt1AccessToken(options: ApiRequestOptions): string | null {
  if (options.includeAuth === false) {
    return null;
  }

  if (options.headers) {
    const callerAuth = new Headers(options.headers).get('Authorization');
    if (callerAuth) {
      if (callerAuth.slice(0, 7).toLowerCase() === 'bearer ') {
        const token = callerAuth.slice(7).trim();
        return token.length > 0 ? token : null;
      }
      return null;
    }
  }

  return registeredAuthHooks.getAccessToken?.() ?? null;
}

function buildHeaders(
  options: ApiRequestOptions,
  hasJsonBody: boolean,
  overrides?: TokenOverrides,
): Headers {
  const headers = new Headers(options.headers);

  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  if (hasJsonBody && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  if (overrides?.forceAuthOverride) {
    if (overrides.accessToken) {
      headers.set('Authorization', `Bearer ${overrides.accessToken}`);
    } else {
      headers.delete('Authorization');
    }
  } else if (options.includeAuth !== false && !headers.has('Authorization')) {
    const accessToken = overrides?.accessToken ?? registeredAuthHooks.getAccessToken?.();
    if (accessToken) {
      headers.set('Authorization', `Bearer ${accessToken}`);
    }
  }

  if (overrides?.refreshCsrf) {
    const csrfToken = registeredAuthHooks.getCsrfToken?.();
    if (csrfToken) {
      headers.set('X-CSRF-Token', csrfToken);
    }
  } else if (options.includeCsrf && !headers.has('X-CSRF-Token')) {
    const csrfToken = registeredAuthHooks.getCsrfToken?.();
    if (csrfToken) {
      headers.set('X-CSRF-Token', csrfToken);
    }
  }

  return headers;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }

  if (signal.aborted) {
    return Promise.reject(
      new ApiError({
        status: 0,
        code: 'REQUEST_ABORTED',
        message: 'Request was cancelled',
        isAborted: true,
      }),
    );
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        new ApiError({
          status: 0,
          code: 'REQUEST_ABORTED',
          message: 'Request was cancelled',
          isAborted: true,
        }),
      );
    };

    signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function executeRequestOnce<T>(
  path: string,
  options: ApiRequestOptions,
  overrides?: TokenOverrides,
): Promise<ApiSuccessResult<T>> {
  const { method = 'GET', body, query, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;

  if (signal?.aborted) {
    throw new ApiError({
      status: 0,
      code: 'REQUEST_ABORTED',
      message: 'Request was cancelled before it was sent',
      isAborted: true,
    });
  }

  const url = buildApiUrl(path, query);
  const hasJsonBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
  const headers = buildHeaders(options, hasJsonBody, overrides);

  const controller = new AbortController();
  let didTimeout = false;

  const timeoutId =
    timeoutMs > 0
      ? window.setTimeout(() => {
          didTimeout = true;
          controller.abort();
        }, timeoutMs)
      : undefined;

  const onCallerAbort = () => {
    controller.abort();
  };

  if (signal) {
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: hasJsonBody ? JSON.stringify(body) : undefined,
      credentials: 'include',
      signal: controller.signal,
    });
  } catch (err) {
    if (didTimeout) {
      throw new ApiError({
        status: 0,
        code: 'REQUEST_TIMEOUT',
        message: `Request timed out after ${timeoutMs}ms`,
        isTimeout: true,
      });
    }
    if (signal?.aborted) {
      throw new ApiError({
        status: 0,
        code: 'REQUEST_ABORTED',
        message: 'Request was cancelled',
        isAborted: true,
      });
    }
    throw new ApiError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: err instanceof Error ? err.message : 'Network request failed',
      isNetworkError: true,
    });
  } finally {
    if (timeoutId !== undefined) {
      window.clearTimeout(timeoutId);
    }
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }

  const headerRequestId = response.headers.get('X-Request-Id') ?? undefined;

  if (response.status === 204 || response.headers.get('content-length') === '0') {
    if (!response.ok) {
      throw new ApiError({
        status: response.status,
        code: 'HTTP_ERROR',
        message: response.statusText || `Request failed with status ${response.status}`,
        requestId: headerRequestId,
      });
    }
    return {
      data: undefined as T,
      requestId: headerRequestId,
    };
  }

  const rawText = await response.text();
  if (rawText.trim().length === 0) {
    if (!response.ok) {
      throw new ApiError({
        status: response.status,
        code: 'HTTP_ERROR',
        message: response.statusText || `Request failed with status ${response.status}`,
        requestId: headerRequestId,
      });
    }
    return {
      data: undefined as T,
      requestId: headerRequestId,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ApiError({
      status: response.status,
      code: response.ok ? 'INVALID_RESPONSE' : 'HTTP_ERROR',
      message: response.ok
        ? 'Server returned non-JSON response'
        : response.statusText || `Request failed with status ${response.status}`,
      requestId: headerRequestId,
    });
  }

  if (!response.ok || isErrorPayload(parsed)) {
    if (isErrorPayload(parsed)) {
      throw new ApiError({
        status: response.status,
        code: parsed.code,
        message: parsed.message,
        requestId: parsed.requestId ?? headerRequestId,
        details: parsed.details,
      });
    }

    throw new ApiError({
      status: response.status,
      code: 'HTTP_ERROR',
      message: response.statusText || `Request failed with status ${response.status}`,
      requestId: headerRequestId,
    });
  }

  if (isSuccessPayload<T>(parsed)) {
    return {
      data: parsed.data,
      meta: parsed.meta,
      requestId: parsed.requestId ?? headerRequestId,
    };
  }

  return {
    data: parsed as T,
    requestId: headerRequestId,
  };
}

/**
 * Executes an API request and returns `{ data, meta, requestId }`.
 * Eligible 401 responses invoke `onUnauthorized` and retry at most once.
 */
export async function requestWithMeta<T>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiSuccessResult<T>> {
  const attempt1Token = resolveAttempt1AccessToken(options);

  try {
    return await executeRequestOnce<T>(path, options, { accessToken: attempt1Token });
  } catch (err) {
    const canAttemptRefresh =
      err instanceof ApiError &&
      err.isHttpError &&
      err.status === 401 &&
      !options.skipAuthRefresh &&
      options.includeAuth !== false &&
      attempt1Token !== null &&
      Boolean(registeredAuthHooks.onUnauthorized) &&
      !options.signal?.aborted;

    if (!canAttemptRefresh || !registeredAuthHooks.onUnauthorized) {
      throw err;
    }

    const nextToken = await awaitWithAbort(
      registeredAuthHooks.onUnauthorized({ failedAccessToken: attempt1Token }),
      options.signal,
    );

    if (!nextToken) {
      throw err;
    }

    return executeRequestOnce<T>(path, options, {
      accessToken: nextToken,
      forceAuthOverride: true,
      refreshCsrf: Boolean(options.includeCsrf),
    });
  }
}

export async function request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const result = await requestWithMeta<T>(path, options);
  return result.data;
}

export const apiClient = {
  request,
  requestWithMeta,
  get: <T>(path: string, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'GET' }),
  post: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'POST', body }),
  put: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'PUT', body }),
  patch: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'PATCH', body }),
  delete: <T>(path: string, options?: Omit<ApiRequestOptions, 'method'>) =>
    request<T>(path, { ...options, method: 'DELETE' }),
};

export interface HealthResponse {
  success: boolean;
  data: {
    status: string;
    environment: string;
    timestamp: string;
    uptimeSeconds: number;
  };
}

export async function fetchHealth(): Promise<HealthResponse> {
  const result = await requestWithMeta<HealthResponse['data']>('/health');
  return {
    success: true,
    data: result.data,
  };
}

export { ApiError };
export type {
  ApiClientAuthHooks,
  ApiErrorResponse,
  ApiRequestOptions,
  ApiResponseMeta,
  ApiSuccessResponse,
  ApiSuccessResult,
  PaginationMeta,
  UnauthorizedContext,
} from '../types/api.ts';
