import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, getToken, setToken, setUnauthorizedHandler } from "../api/client";
import type { ProjectSummary, User } from "../api/types";

type AuthStatus = "loading" | "authenticated" | "anonymous";

interface AuthContextValue {
  status: AuthStatus;
  user: User | null;
  project: ProjectSummary | null;
  login: (email: string, password: string) => Promise<void>;
  loginWithToken: (token: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setTokenState] = useState<string | null>(() => getToken());
  const [user, setUser] = useState<User | null>(null);
  const [project, setProject] = useState<ProjectSummary | null>(null);
  const [status, setStatus] = useState<AuthStatus>(() => (getToken() ? "loading" : "anonymous"));

  const logout = useCallback(() => {
    setToken(null);
    setTokenState(null);
    setUser(null);
    setProject(null);
    setStatus("anonymous");
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => logout());
    return () => setUnauthorizedHandler(null);
  }, [logout]);

  useEffect(() => {
    if (!token) {
      setStatus("anonymous");
      return;
    }
    let cancelled = false;
    api
      .me()
      .then((response) => {
        if (cancelled) return;
        if (!response.user) {
          logout();
          return;
        }
        setUser(response.user);
        setProject(response.project);
        setStatus("authenticated");
      })
      .catch(() => {
        if (cancelled) return;
        logout();
      });
    return () => {
      cancelled = true;
    };
  }, [token, logout]);

  const login = useCallback(async (email: string, password: string) => {
    const response = await api.login(email, password);
    setToken(response.token);
    setTokenState(response.token);
    setUser(response.user);
    setStatus("authenticated");
    try {
      const me = await api.me();
      setUser(me.user ?? response.user);
      setProject(me.project);
    } catch {
      // The token is valid; project details will arrive on the next request.
    }
  }, []);

  /** Complete an SSO sign-in with a token issued by the OAuth callback. */
  const loginWithToken = useCallback(async (token: string) => {
    setToken(token);
    setTokenState(token);
    try {
      const me = await api.me();
      if (!me.user) {
        logout();
        throw new Error("SSO token did not resolve to a user");
      }
      setUser(me.user);
      setProject(me.project);
      setStatus("authenticated");
    } catch (error) {
      logout();
      throw error;
    }
  }, [logout]);

  const value = useMemo(
    () => ({ status, user, project, login, loginWithToken, logout }),
    [status, user, project, login, loginWithToken, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used within AuthProvider");
  return context;
}
