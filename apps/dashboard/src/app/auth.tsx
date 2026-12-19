import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo } from 'react';
import { Navigate, useLocation } from 'react-router';
import { api, ApiError, onSessionExpired, setCsrfToken, unwrap } from '../api/client';
import type { Me } from '../api/types';

interface Auth {
  status: 'loading' | 'anonymous' | 'authenticated';
  user: Me['user'] | null;
  login(email: string, password: string, totpCode?: string): Promise<void>;
  logout(): Promise<void>;
}
const AuthContext = createContext<Auth | null>(null);
const ME = ['me'] as const;

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const me = useQuery({
    queryKey: ME,
    staleTime: Infinity,
    queryFn: async (): Promise<Me | null> => {
      try {
        const m = await unwrap(api.GET('/api/v1/auth/me'));
        setCsrfToken(m.csrfToken);
        return m;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
  });

  // Any 401 UNAUTHENTICATED (session expired, logged out in another tab) returns to the login page.
  useEffect(
    () =>
      onSessionExpired(() => {
        setCsrfToken(null);
        qc.setQueryData(ME, null);
      }),
    [qc],
  );

  const login = useCallback(
    async (email: string, password: string, totpCode?: string) => {
      const r = await unwrap(api.POST('/api/v1/auth/login', { body: { email, password, ...(totpCode ? { totpCode } : {}) } }));
      setCsrfToken(r.csrfToken);
      qc.setQueryData(ME, { ...r, mfaVerified: Boolean(totpCode) });
    },
    [qc],
  );
  const logout = useCallback(async () => {
    try {
      await unwrap(api.POST('/api/v1/auth/logout'));
    } finally {
      setCsrfToken(null);
      qc.clear();
      qc.setQueryData(ME, null);
    }
  }, [qc]);

  const value = useMemo<Auth>(
    () => ({
      status: me.data === undefined ? 'loading' : me.data === null ? 'anonymous' : 'authenticated',
      user: me.data?.user ?? null,
      login,
      logout,
    }),
    [me.data, login, logout],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): Auth {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error('useAuth outside AuthProvider');
  return auth;
}

/** Pages behind the session: anonymous visitors go to /login and come back here afterwards. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const location = useLocation();
  if (auth.status === 'loading') return <p className="muted" aria-busy="true">Loading…</p>;
  if (auth.status === 'anonymous') return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  return <>{children}</>;
}
