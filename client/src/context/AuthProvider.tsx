import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ApiError, registerAuthHooks } from '../services/apiClient.ts';
import {
  getAuthCsrf,
  getCurrentUser,
  login as apiLogin,
  logoutAuth,
  refreshAuth,
  register as apiRegister,
} from '../services/authApi.ts';
import type { UnauthorizedContext } from '../types/api.ts';
import type {
  AuthStatus,
  AuthUserView,
  LoginInput,
  RefreshResponseData,
  RegisterInput,
} from '../types/auth.ts';
import {
  AuthContext,
  type AuthContextValue,
  type AuthErrorKind,
  type AuthSessionError,
} from './AuthContext.ts';

export interface AuthProviderProps {
  children: ReactNode;
}

function toSessionError(
  err: unknown,
  fallbackKind: AuthErrorKind,
  fallbackCode: string,
  fallbackMessage: string,
): AuthSessionError {
  if (err instanceof ApiError) {
    let kind: AuthErrorKind = fallbackKind;
    if (err.isNetworkError || err.isTimeout) {
      kind = 'network';
    } else if (err.code === 'REFRESH_SUPERSEDED') {
      kind = 'superseded';
    } else if (err.status === 401 || (err.status === 403 && err.code === 'CSRF_INVALID')) {
      kind = 'unauthenticated';
    } else if (err.isHttpError) {
      kind = 'server';
    }

    return {
      kind,
      code: err.code,
      message: err.message,
      ...(err.status > 0 ? { status: err.status } : {}),
      ...(err.requestId ? { requestId: err.requestId } : {}),
    };
  }

  if (err instanceof Error) {
    return {
      kind: fallbackKind,
      code: fallbackCode,
      message: err.message,
    };
  }

  return {
    kind: fallbackKind,
    code: fallbackCode,
    message: fallbackMessage,
  };
}

function isConfirmedUnauthenticated(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.isHttpError &&
    (err.status === 401 || (err.status === 403 && err.code === 'CSRF_INVALID'))
  );
}

function createSupersededError(): ApiError {
  return new ApiError({
    status: 0,
    code: 'SESSION_SUPERSEDED',
    message: 'Authentication operation was superseded by a newer session action',
    isAborted: true,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * Provides memory-only authentication state, single-flight refresh,
 * StrictMode-safe bootstrap deduplication, and FIFO-serialized cookie mutations.
 */
export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<AuthUserView | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [bootstrapError, setBootstrapError] = useState<AuthSessionError | null>(null);
  const [logoutError, setLogoutError] = useState<AuthSessionError | null>(null);

  const accessTokenRef = useRef<string | null>(null);
  const csrfTokenRef = useRef<string | null>(null);
  const statusRef = useRef<AuthStatus>('loading');
  const sessionGenRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(false);

  const authQueueRef = useRef<Promise<void>>(Promise.resolve());
  const bootstrapPromiseRef = useRef<Promise<void> | null>(null);
  const bootstrapGenRef = useRef<number | null>(null);
  const refreshPromiseRef = useRef<Promise<string | null> | null>(null);

  const setAccessTokenSync = useCallback((next: string | null) => {
    accessTokenRef.current = next;
    if (isMountedRef.current) {
      setAccessToken(next);
    }
  }, []);

  const setCsrfTokenSync = useCallback((next: string | null) => {
    csrfTokenRef.current = next;
    if (isMountedRef.current) {
      setCsrfToken(next);
    }
  }, []);

  const setStatusSync = useCallback((next: AuthStatus) => {
    statusRef.current = next;
    if (isMountedRef.current) {
      setStatus(next);
    }
  }, []);

  const enqueueAuthMutation = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = authQueueRef.current.then(task, task);
    authQueueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const clearSession = useCallback(() => {
    sessionGenRef.current += 1;
    refreshPromiseRef.current = null;
    bootstrapPromiseRef.current = null;
    bootstrapGenRef.current = null;

    setAccessTokenSync(null);
    setCsrfTokenSync(null);
    setStatusSync('unauthenticated');
    if (isMountedRef.current) {
      setUser(null);
      setBootstrapError(null);
      setLogoutError(null);
    }
  }, [setAccessTokenSync, setCsrfTokenSync, setStatusSync]);

  const refreshAuthWithBoundedRecovery = useCallback(
    async (gen: number): Promise<RefreshResponseData> => {
      try {
        return await refreshAuth();
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.code === 'REFRESH_SUPERSEDED') {
          const jitterMs = 75 + Math.floor(Math.random() * 75);
          await sleep(jitterMs);
          if (gen !== sessionGenRef.current) {
            throw err;
          }

          const csrfRes = await getAuthCsrf();
          if (gen !== sessionGenRef.current) {
            throw err;
          }
          setCsrfTokenSync(csrfRes.csrfToken);

          return await refreshAuth();
        }
        throw err;
      }
    },
    [setCsrfTokenSync],
  );

  const executeBootstrap = useCallback(
    async (gen: number): Promise<void> => {
      if (gen !== sessionGenRef.current || !isMountedRef.current) {
        return;
      }

      try {
        const csrfRes = await getAuthCsrf();
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return;
        }
        setCsrfTokenSync(csrfRes.csrfToken);
      } catch (err) {
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return;
        }
        setAccessTokenSync(null);
        setUser(null);
        setStatusSync('unauthenticated');
        setBootstrapError(
          toSessionError(
            err,
            'network',
            'BOOTSTRAP_CSRF_FAILED',
            'Failed to acquire CSRF token during session initialization',
          ),
        );
        return;
      }

      try {
        const refreshRes = await refreshAuthWithBoundedRecovery(gen);
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return;
        }
        setAccessTokenSync(refreshRes.accessToken);
        setCsrfTokenSync(refreshRes.csrfToken);
      } catch (err) {
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return;
        }
        setAccessTokenSync(null);
        setUser(null);
        setStatusSync('unauthenticated');

        if (isConfirmedUnauthenticated(err)) {
          // Keep pre-auth CSRF token when guest lacks cara_rt (403 CSRF_INVALID).
          if (!(err instanceof ApiError && err.status === 403 && err.code === 'CSRF_INVALID')) {
            setCsrfTokenSync(null);
          }
          setBootstrapError(null);
        } else {
          setBootstrapError(
            toSessionError(
              err,
              'network',
              'BOOTSTRAP_REFRESH_FAILED',
              'Failed to verify session during initialization',
            ),
          );
        }
        return;
      }

      try {
        const meRes = await getCurrentUser();
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return;
        }
        setUser(meRes.user);
        setStatusSync('authenticated');
        setBootstrapError(null);
      } catch (err) {
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return;
        }
        setAccessTokenSync(null);
        setUser(null);
        setStatusSync('unauthenticated');

        if (isConfirmedUnauthenticated(err)) {
          setCsrfTokenSync(null);
          setBootstrapError(null);
        } else {
          setBootstrapError(
            toSessionError(
              err,
              'network',
              'BOOTSTRAP_USER_FAILED',
              'Failed to load user profile during initialization',
            ),
          );
        }
      }
    },
    [refreshAuthWithBoundedRecovery, setAccessTokenSync, setCsrfTokenSync, setStatusSync],
  );

  const startBootstrapIfNeeded = useCallback(
    (gen: number): Promise<void> => {
      if (bootstrapPromiseRef.current !== null && bootstrapGenRef.current === gen) {
        return bootstrapPromiseRef.current;
      }

      const promise = enqueueAuthMutation(() => executeBootstrap(gen));
      bootstrapPromiseRef.current = promise;
      bootstrapGenRef.current = gen;

      const cleanup = () => {
        if (bootstrapPromiseRef.current === promise) {
          bootstrapPromiseRef.current = null;
          bootstrapGenRef.current = null;
        }
      };
      void promise.then(cleanup, cleanup);

      return promise;
    },
    [enqueueAuthMutation, executeBootstrap],
  );

  const retryBootstrap = useCallback((): Promise<void> => {
    const gen = ++sessionGenRef.current;
    refreshPromiseRef.current = null;
    bootstrapPromiseRef.current = null;
    bootstrapGenRef.current = null;

    setAccessTokenSync(null);
    setStatusSync('loading');
    if (isMountedRef.current) {
      setUser(null);
      setBootstrapError(null);
    }

    return startBootstrapIfNeeded(gen);
  }, [setAccessTokenSync, setStatusSync, startBootstrapIfNeeded]);

  const executeSingleFlightRefresh = useCallback(
    async (gen: number): Promise<string | null> => {
      if (gen !== sessionGenRef.current || !isMountedRef.current) {
        return null;
      }

      if (csrfTokenRef.current === null) {
        try {
          const csrfRes = await getAuthCsrf();
          if (gen !== sessionGenRef.current || !isMountedRef.current) {
            return null;
          }
          setCsrfTokenSync(csrfRes.csrfToken);
        } catch (err) {
          if (gen === sessionGenRef.current && isConfirmedUnauthenticated(err)) {
            clearSession();
          }
          return null;
        }
      }

      try {
        const refreshRes = await refreshAuthWithBoundedRecovery(gen);
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return null;
        }
        setAccessTokenSync(refreshRes.accessToken);
        setCsrfTokenSync(refreshRes.csrfToken);
        return refreshRes.accessToken;
      } catch (err) {
        if (gen !== sessionGenRef.current || !isMountedRef.current) {
          return null;
        }
        if (isConfirmedUnauthenticated(err)) {
          clearSession();
        }
        return null;
      }
    },
    [clearSession, refreshAuthWithBoundedRecovery, setAccessTokenSync, setCsrfTokenSync],
  );

  const refreshSession = useCallback((): Promise<string | null> => {
    if (statusRef.current === 'unauthenticated' || accessTokenRef.current === null) {
      return Promise.resolve(null);
    }

    if (refreshPromiseRef.current !== null) {
      return refreshPromiseRef.current;
    }

    const gen = sessionGenRef.current;
    const promise = enqueueAuthMutation(() => executeSingleFlightRefresh(gen));
    refreshPromiseRef.current = promise;

    const cleanup = () => {
      if (refreshPromiseRef.current === promise) {
        refreshPromiseRef.current = null;
      }
    };
    void promise.then(cleanup, cleanup);

    return promise;
  }, [enqueueAuthMutation, executeSingleFlightRefresh]);

  const handleUnauthorized = useCallback(
    ({ failedAccessToken }: UnauthorizedContext): Promise<string | null> => {
      if (failedAccessToken === null) {
        return Promise.resolve(null);
      }

      if (statusRef.current === 'unauthenticated' || accessTokenRef.current === null) {
        return Promise.resolve(null);
      }

      if (accessTokenRef.current !== failedAccessToken) {
        return Promise.resolve(accessTokenRef.current);
      }

      return refreshSession();
    },
    [refreshSession],
  );

  const invalidateServerSessionForReauth = useCallback(
    async (opGen: number): Promise<void> => {
      try {
        const csrfRes = await getAuthCsrf();
        if (opGen !== sessionGenRef.current) {
          throw createSupersededError();
        }
        setCsrfTokenSync(csrfRes.csrfToken);

        await logoutAuth();
        if (opGen !== sessionGenRef.current) {
          throw createSupersededError();
        }
      } finally {
        if (opGen === sessionGenRef.current) {
          setCsrfTokenSync(null);
        }
      }
    },
    [setCsrfTokenSync],
  );

  const authenticate = useCallback(
    (
      mode: 'login' | 'register',
      input: LoginInput | RegisterInput,
    ): Promise<AuthUserView> => {
      const hadLocalSession =
        accessTokenRef.current !== null || statusRef.current === 'authenticated';
      const opGen = ++sessionGenRef.current;

      refreshPromiseRef.current = null;
      bootstrapPromiseRef.current = null;
      bootstrapGenRef.current = null;

      setAccessTokenSync(null);
      setCsrfTokenSync(null);
      setStatusSync('unauthenticated');
      if (isMountedRef.current) {
        setUser(null);
        setBootstrapError(null);
      }

      return enqueueAuthMutation(async () => {
        if (opGen !== sessionGenRef.current) {
          throw createSupersededError();
        }

        if (hadLocalSession) {
          await invalidateServerSessionForReauth(opGen);
        }

        const csrfRes = await getAuthCsrf();
        if (opGen !== sessionGenRef.current) {
          throw createSupersededError();
        }
        setCsrfTokenSync(csrfRes.csrfToken);

        const submit = () =>
          mode === 'login'
            ? apiLogin(input as LoginInput)
            : apiRegister(input as RegisterInput);

        let authRes;
        try {
          authRes = await submit();
        } catch (err) {
          if (opGen !== sessionGenRef.current) {
            throw createSupersededError();
          }

          if (err instanceof ApiError && err.status === 403 && err.code === 'CSRF_INVALID') {
            setCsrfTokenSync(null);
            await invalidateServerSessionForReauth(opGen);

            const freshCsrf = await getAuthCsrf();
            if (opGen !== sessionGenRef.current) {
              throw createSupersededError();
            }
            setCsrfTokenSync(freshCsrf.csrfToken);

            authRes = await submit();
          } else {
            throw err;
          }
        }

        if (opGen !== sessionGenRef.current) {
          throw createSupersededError();
        }

        setAccessTokenSync(authRes.accessToken);
        setCsrfTokenSync(authRes.csrfToken);
        setStatusSync('authenticated');
        if (isMountedRef.current) {
          setUser(authRes.user);
          setBootstrapError(null);
          setLogoutError(null);
        }

        return authRes.user;
      });
    },
    [
      enqueueAuthMutation,
      invalidateServerSessionForReauth,
      setAccessTokenSync,
      setCsrfTokenSync,
      setStatusSync,
    ],
  );

  const login = useCallback(
    (input: LoginInput): Promise<AuthUserView> => authenticate('login', input),
    [authenticate],
  );

  const register = useCallback(
    (input: RegisterInput): Promise<AuthUserView> => authenticate('register', input),
    [authenticate],
  );

  const logout = useCallback((): Promise<void> => {
    const opGen = ++sessionGenRef.current;

    refreshPromiseRef.current = null;
    bootstrapPromiseRef.current = null;
    bootstrapGenRef.current = null;

    setAccessTokenSync(null);
    setCsrfTokenSync(null);
    setStatusSync('unauthenticated');
    if (isMountedRef.current) {
      setUser(null);
      setBootstrapError(null);
      setLogoutError(null);
    }

    return enqueueAuthMutation(async () => {
      if (opGen !== sessionGenRef.current) {
        return;
      }

      try {
        const csrfRes = await getAuthCsrf();
        if (opGen !== sessionGenRef.current) {
          return;
        }
        setCsrfTokenSync(csrfRes.csrfToken);

        await logoutAuth();
        if (opGen !== sessionGenRef.current) {
          return;
        }
        if (isMountedRef.current) {
          setLogoutError(null);
        }
      } catch (err) {
        if (opGen !== sessionGenRef.current || !isMountedRef.current) {
          return;
        }
        setLogoutError(
          toSessionError(
            err,
            'network',
            'LOGOUT_FAILED',
            'Failed to revoke server session during logout',
          ),
        );
      } finally {
        if (opGen === sessionGenRef.current) {
          setCsrfTokenSync(null);
        }
      }
    });
  }, [enqueueAuthMutation, setAccessTokenSync, setCsrfTokenSync, setStatusSync]);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    registerAuthHooks({
      getAccessToken: () => accessTokenRef.current,
      getCsrfToken: () => csrfTokenRef.current,
      onUnauthorized: handleUnauthorized,
    });

    return () => {
      isMountedRef.current = false;
      registerAuthHooks({});
    };
  }, [handleUnauthorized]);

  useEffect(() => {
    isMountedRef.current = true;
    void startBootstrapIfNeeded(sessionGenRef.current);

    return () => {
      isMountedRef.current = false;
    };
  }, [startBootstrapIfNeeded]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      accessToken,
      csrfToken,
      status,
      bootstrapError,
      logoutError,
      login,
      register,
      logout,
      refreshSession,
      clearSession,
      retryBootstrap,
    }),
    [
      user,
      accessToken,
      csrfToken,
      status,
      bootstrapError,
      logoutError,
      login,
      register,
      logout,
      refreshSession,
      clearSession,
      retryBootstrap,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
