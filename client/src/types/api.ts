export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface ApiResponseMeta {
  pagination?: PaginationMeta;
  page?: number;
  limit?: number;
  total?: number;
  totalPages?: number;
  view?: string;
  [key: string]: unknown;
}

export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  requestId?: string;
  meta?: ApiResponseMeta;
}

export interface ApiErrorResponse {
  success: false;
  code: string;
  message: string;
  requestId?: string;
  details?: unknown;
}

export interface ApiSuccessResult<T> {
  data: T;
  meta?: ApiResponseMeta;
  requestId?: string;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type QueryParamValue = string | number | boolean | null | undefined;

export interface ApiRequestOptions {
  method?: HttpMethod;
  body?: unknown;
  query?: Record<string, QueryParamValue>;
  headers?: HeadersInit;
  signal?: AbortSignal;
  timeoutMs?: number;
  includeAuth?: boolean;
  includeCsrf?: boolean;
  skipAuthRefresh?: boolean;
}

export interface UnauthorizedContext {
  failedAccessToken: string | null;
}

export interface ApiClientAuthHooks {
  getAccessToken?: () => string | null;
  getCsrfToken?: () => string | null;
  onUnauthorized?: (context: UnauthorizedContext) => Promise<string | null>;
}

export interface ApiErrorInit {
  status: number;
  code: string;
  message: string;
  requestId?: string;
  details?: unknown;
  isNetworkError?: boolean;
  isTimeout?: boolean;
  isAborted?: boolean;
}

/**
 * Structured error representing HTTP, network, timeout, or cancellation failures.
 */
export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly requestId?: string;
  public readonly details?: unknown;
  public readonly isNetworkError: boolean;
  public readonly isTimeout: boolean;
  public readonly isAborted: boolean;
  public readonly isHttpError: boolean;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.details = init.details;
    this.isNetworkError = init.isNetworkError ?? false;
    this.isTimeout = init.isTimeout ?? false;
    this.isAborted = init.isAborted ?? false;
    this.isHttpError = !this.isNetworkError && !this.isTimeout && !this.isAborted && init.status > 0;
  }
}
