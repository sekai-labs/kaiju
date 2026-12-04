import { useEffect, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { api, errorMessage } from "../api/client";
import type { AuthProviderSummary } from "../api/types";
import { Button, Field, FormError, Input } from "../components/ui";
import { Icon } from "../components/Icon";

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
  const { login, loginWithToken } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/runs";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [providers, setProviders] = useState<AuthProviderSummary[]>([]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const token = params.get("token");
    const oauthError = params.get("error");
    const returnTo = params.get("returnTo");
    if (token || oauthError) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    if (token) {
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
    return () => {
      cancelled = true;
    };
  }, [loginWithToken, navigate, from]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login(email.trim(), password);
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
            <p className="eyebrow">Operator access</p>
            <h2>Sign in</h2>
            <p className="muted">Authenticate against the kaiju API to open the control plane.</p>
          </header>

          {error !== null && (
            <FormError>
              <strong>Sign-in failed</strong>
              <p>{errorMessage(error)}</p>
            </FormError>
          )}

          {completing && <p className="muted login-completing" role="status">Completing single sign-on…</p>}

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

          <Field label="Password" htmlFor="password" required>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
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
            Open control plane
          </Button>

          <p className="login-fineprint">
            The JWT is kept in this browser only. All requests are scoped to your project.
          </p>
        </form>
      </section>
    </div>
  );
}
