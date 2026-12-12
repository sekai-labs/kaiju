import { useEffect, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../../../shared/auth/AuthContext";
import { api, errorMessage } from "../../../shared/api/client";
import type { AuthProviderSummary } from "../../../shared/api/types";
import { Button, Field, FormError, Input } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";

function ssoErrorMessage(code: string): string {
  switch (code) {
    case "access_denied":
      return "The identity provider cancelled the sign-in.";
    case "invalid_state":
      return "This sign-in link expired or was already used. Start again.";
    case "oauth_failed":
      return "The identity provider could not complete sign-in.";
    default:
      return "Single sign-on failed. Try again or use your password.";
  }
}

export function LoginPage() {
  const { login, register, verifyTotp, loginWithToken } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/runs";
  const [mode, setMode] = useState<"signin" | "register">("signin");
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [totpChallenge, setTotpChallenge] = useState<string | null>(null);
  const [totpReturnTo, setTotpReturnTo] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [providers, setProviders] = useState<AuthProviderSummary[]>([]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const token = params.get("token");
    const challenge = params.get("totpChallenge");
    const oauthError = params.get("error");
    const returnTo = params.get("returnTo");
    if (token || challenge || oauthError) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    if (challenge) {
      setTotpChallenge(challenge);
      setTotpReturnTo(returnTo);
    } else if (token) {
      setCompleting(true);
      loginWithToken(token)
        .then(() => {
          const target = returnTo && returnTo.startsWith("/") && !returnTo.startsWith("//") ? returnTo : from;
          navigate(target, { replace: true });
        })
        .catch((cause: unknown) => setError(cause))
        .finally(() => setCompleting(false));
    } else if (oauthError) {
      setError(new Error(ssoErrorMessage(oauthError)));
    }

    let cancelled = false;
    api
      .listPublicProviders()
      .then((response) => {
        if (!cancelled) setProviders(response.items);
      })
      .catch(() => {
        // Password sign-in remains available when provider discovery fails.
      });
    api
      .getMeta()
      .then((meta) => {
        if (!cancelled) setAllowRegistration(Boolean(meta.allowRegistration));
      })
      .catch(() => {
        // Registration toggle stays hidden when API metadata is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, [loginWithToken, navigate, from]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (totpChallenge) {
        await verifyTotp(totpChallenge, totpCode.trim());
        const target =
          totpReturnTo && totpReturnTo.startsWith("/") && !totpReturnTo.startsWith("//") ? totpReturnTo : from;
        navigate(target, { replace: true });
        return;
      }
      if (mode === "register") {
        await register(email.trim(), password, displayName);
        navigate(from, { replace: true });
        return;
      }
      const result = await login(email.trim(), password);
      if (result.requiresTotp) {
        setTotpChallenge(result.challengeToken);
        setTotpReturnTo(from);
        setTotpCode("");
        return;
      }
      navigate(from, { replace: true });
    } catch (cause) {
      setError(cause);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="login-shell">
      <section className="login-brand" aria-label="kaiju">
        <div className="login-grid" aria-hidden="true" />
        <div className="login-brand-inner">
          <div className="brand brand-login">
            <div className="brand-mark" aria-hidden="true">
              <span /><span /><span /><span /><span />
            </div>
            <div className="brand-text">
              <span className="brand-word">kaiju</span>
              <span className="brand-sub">load control</span>
            </div>
          </div>
          <h1>Release the kaiju<br />on your API.</h1>
          <p className="login-lede">
            Distributed k6 load testing with plans as data. Watch throughput, latency and failure
            budgets converge — or break — from one control plane.
          </p>
          <dl className="login-facts">
            <div><dt>Executors</dt><dd>6 k6 modes</dd></div>
            <div><dt>Signals</dt><dd>RPS · VUs · p95 · errors</dd></div>
            <div><dt>Verdicts</dt><dd>SLO-driven</dd></div>
          </dl>
        </div>
        <div className="login-rule" aria-hidden="true">
          <span>KAIJU // CONTROL PLANE</span>
          <span>v0.1</span>
        </div>
      </section>

      <section className="login-panel">
        <form className="login-form" onSubmit={onSubmit} noValidate>
          <header className="login-form-head">
            <p className="eyebrow">
              {totpChallenge ? "Two-factor verification" : mode === "register" ? "New account" : "Operator access"}
            </p>
            <h2>
              {totpChallenge ? "Enter authenticator code" : mode === "register" ? "Create account" : "Sign in"}
            </h2>
            <p className="muted">
              {totpChallenge
                ? "Enter the 6-digit TOTP code from your authenticator app to finish signing in."
                : mode === "register"
                  ? "Create a Kaiju account and a personal project to get started."
                  : "Authenticate against the kaiju API to open the control plane."}
            </p>
          </header>

          {error !== null && (
            <FormError>
              <strong>{mode === "register" ? "Registration failed" : "Sign-in failed"}</strong>
              <p>{errorMessage(error)}</p>
            </FormError>
          )}

          {completing && <p className="muted login-completing" role="status">Completing single sign-on…</p>}

          {totpChallenge ? (
            <>
              <Field label="Verification code" htmlFor="totp-code" required>
                <Input
                  id="totp-code"
                  name="totpCode"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={totpCode}
                  onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, ""))}
                  placeholder="000000"
                  required
                  autoFocus
                />
              </Field>
              <Button
                type="submit"
                variant="primary"
                loading={submitting}
                icon={submitting ? undefined : <Icon name="chevronRight" size={15} />}
                className="login-submit"
                disabled={totpCode.trim().length !== 6 || completing}
              >
                Verify and sign in
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="login-submit"
                onClick={() => {
                  setTotpChallenge(null);
                  setTotpReturnTo(null);
                  setTotpCode("");
                  setError(null);
                }}
              >
                Back to sign in
              </Button>
            </>
          ) : (
            <>
              {providers.length > 0 && (
                <div className="login-providers">
                  {providers.map((provider) => (
                    <a
                      key={provider.id}
                      className="btn btn-default btn-md login-provider"
                      href={`/api/auth/oauth/${provider.id}/start?return_to=${encodeURIComponent(from)}`}
                    >
                      <span className={`provider-glyph provider-glyph-${provider.type}`} aria-hidden="true">
                        {provider.type === "google" ? "G" : provider.type === "github" ? "GH" : "SSO"}
                      </span>
                      <span>Continue with {provider.name}</span>
                    </a>
                  ))}
                  <div className="login-divider" aria-hidden="true"><span>or use email</span></div>
                </div>
              )}

              <Field label="Email" htmlFor="email" required>
                <Input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="operator@example.com"
                  required
                  autoFocus={providers.length === 0}
                />
              </Field>

              {mode === "register" && (
                <Field label="Display name" htmlFor="display-name">
                  <Input
                    id="display-name"
                    name="displayName"
                    type="text"
                    autoComplete="name"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder="Alex Rivera"
                  />
                </Field>
              )}

              <Field label="Password" htmlFor="password" required>
                <Input
                  id="password"
                  name="password"
                  type="password"
                  autoComplete={mode === "register" ? "new-password" : "current-password"}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="••••••••••••"
                  required
                />
              </Field>

              <Button
                type="submit"
                variant="primary"
                loading={submitting}
                icon={submitting ? undefined : <Icon name="chevronRight" size={15} />}
                className="login-submit"
                disabled={!email || !password || completing}
              >
                {mode === "register" ? "Create account" : "Open control plane"}
              </Button>

              {allowRegistration && (
                <Button
                  type="button"
                  variant="ghost"
                  className="login-submit"
                  onClick={() => {
                    setMode((prev) => (prev === "signin" ? "register" : "signin"));
                    setError(null);
                  }}
                >
                  {mode === "register" ? "Already have an account? Sign in" : "Need an account? Create account"}
                </Button>
              )}
            </>
          )}

          <p className="login-fineprint">
            The JWT is kept in this browser only. All requests are scoped to your project.
          </p>

          <div className="mt-3 flex items-center justify-center gap-2">
            <a
              href="https://github.com/sekai-labs/kaiju"
              target="_blank"
              rel="noopener noreferrer"
              className="icon-btn"
              title="GitHub repository"
              aria-label="GitHub repository"
            >
              <Icon name="github" size={16} />
            </a>
            <a
              href="https://codeberg.org/sekai-labs/kaiju"
              target="_blank"
              rel="noopener noreferrer"
              className="icon-btn"
              title="Codeberg repository"
              aria-label="Codeberg repository"
            >
              <Icon name="codeberg" size={16} />
            </a>
          </div>
        </form>
      </section>
    </div>
  );
}
