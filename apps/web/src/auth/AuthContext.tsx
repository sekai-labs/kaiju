import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, getToken, setToken, setUnauthorizedHandler } from "../api/client";
import type { ProjectSummary, User } from "../api/types";

type AuthStatus = "loading" | "authenticated" | "anonymous";

interface AuthContextValue {
  status: AuthStatus;
  user: User | null;
  project: ProjectSummary | null;
  login: (email: string, password: string) => Promise<{ requiresTotp: true; challengeToken: string } | { requiresTotp: false }>;
  register: (email: string, password: string, displayName?: string) => Promise<void>;
  verifyTotp: (challengeToken: string, code: string) => Promise<void>;
  loginWithToken: (token: string) => Promise<void>;
  switchProject: (projectId: string) => Promise<void>;
  refreshUser: () => Promise<void>;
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

  const completeSession = useCallback(async (nextToken: string, fallbackUser?: User) => {
    setToken(nextToken);
    setTokenState(nextToken);
    if (fallbackUser) {
      setUser(fallbackUser);
      setStatus("authenticated");
    }
    try {
      const me = await api.me();
      if (!me.user) {
        logout();
        throw new Error("Token did not resolve to a user");
      }
      setUser(me.user);
      setProject(me.project);
      setStatus("authenticated");
    } catch (error) {
      if (!fallbackUser) {
        logout();
        throw error;
      }
    }
  }, [logout]);

  const login = useCallback(async (email: string, password: string) => {
    const response = await api.login(email, password);
    if ("requiresTotp" in response && response.requiresTotp) {
      return { requiresTotp: true as const, challengeToken: response.challengeToken };
    }
    if (!("token" in response)) {
      throw new Error("Unexpected login response");
    }
    await completeSession(response.token, response.user);
    return { requiresTotp: false as const };
  }, [completeSession]);

  const register = useCallback(async (email: string, password: string, displayName?: string) => {
    const response = await api.register({
      email,
      password,
      ...(displayName?.trim() ? { displayName: displayName.trim() } : {}),
    });
    await completeSession(response.token, response.user);
  }, [completeSession]);

  const verifyTotp = useCallback(async (challengeToken: string, code: string) => {
    const response = await api.verifyTotpLogin(challengeToken, code);
    await completeSession(response.token, response.user);
  }, [completeSession]);

  /** Complete an SSO sign-in with a token issued by the OAuth callback. */
  const loginWithToken = useCallback(async (nextToken: string) => {
    await completeSession(nextToken);
  }, [completeSession]);

  const refreshUser = useCallback(async () => {
    const me = await api.me();
    if (me.user) {
      setUser(me.user);
      setProject(me.project);
    }
  }, []);

  const switchProject = useCallback(async (projectId: string) => {
    const response = await api.switchProject(projectId);
    await completeSession(response.token);
    window.location.reload();
  }, [completeSession]);

  const value = useMemo(
    () => ({ status, user, project, login, register, verifyTotp, loginWithToken, switchProject, refreshUser, logout }),
    [status, user, project, login, register, verifyTotp, loginWithToken, switchProject, refreshUser, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used within AuthProvider");
  return context;
}
