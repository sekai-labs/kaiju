import { useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { errorMessage } from "../api/client";
import { Button, Field, FormError, Input } from "../components/ui";
import { Icon } from "../components/Icon";

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/runs";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);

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
              autoFocus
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
            disabled={!email || !password}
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
