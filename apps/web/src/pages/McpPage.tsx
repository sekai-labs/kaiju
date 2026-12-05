import { useMemo, useState } from "react";
import { api, errorMessage, getToken } from "../api/client";
import type { ApiTokenDto, CreatedApiToken } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { useResource } from "../hooks/useResource";
import { Badge, Button, Checkbox, Field, FormError, Input, LoadingBlock, Modal, Panel } from "../components/ui";
import { Icon } from "../components/Icon";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";
import { formatDateTime } from "../lib/format";

const ALL_SCOPES = ["read", "write", "run", "mcp"] as const;
type TokenScope = (typeof ALL_SCOPES)[number];

function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  return (
    <Button size="sm" variant="ghost" icon={<Icon name={copied ? "check" : "code"} size={13} />} onClick={copy}>
      {copied ? "Copied" : label}
    </Button>
  );
}

export function McpPage() {
  const { user } = useAuth();
  const canCreate = user?.role === "admin" || user?.role === "member";
  const info = useResource((signal) => api.getMcpInfo(signal), []);
  const tokens = useResource((signal) => api.listTokens(signal), []);
  const [search, setSearch] = useState("");
  const [name, setName] = useState("mcp-client");
  const [scopes, setScopes] = useState<TokenScope[]>(["read", "write", "run", "mcp"]);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [testState, setTestState] = useState<"idle" | "testing" | "ok" | "failed">("idle");
  const [testDetail, setTestDetail] = useState("");

  const endpoint = new URL("/mcp", window.location.origin).toString();
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    const sourceGroups = info.data?.groups ?? [];
    const sourceResources = info.data?.resources ?? [];
    if (!query) return { groups: sourceGroups, resources: sourceResources };
    return {
      groups: sourceGroups
        .map((group) => ({
          ...group,
          tools: group.tools.filter((tool) =>
            `${group.label} ${tool.name} ${tool.title} ${tool.description}`.toLowerCase().includes(query),
          ),
        }))
        .filter((group) => group.tools.length > 0),
      resources: sourceResources.filter((resource) =>
        `${resource.title} ${resource.uri} ${resource.description}`.toLowerCase().includes(query),
      ),
    };
  }, [info.data, search]);

  const claudeCommand = `claude mcp add --transport http kaiju ${endpoint} \\\n  --header "Authorization: Bearer <YOUR_TOKEN>"`;
  const clientConfig = JSON.stringify(
    {
      mcpServers: {
        kaiju: {
          type: "http",
          url: endpoint,
          headers: { Authorization: "Bearer <YOUR_TOKEN>" },
        },
      },
    },
    null,
    2,
  );

  function toggleScope(scope: TokenScope, checked: boolean) {
    setScopes((current) =>
      checked ? Array.from(new Set([...current, scope])) : current.filter((candidate) => candidate !== scope),
    );
  }

  async function createToken() {
    setCreating(true);
    setCreateError(null);
    try {
      const token = await api.createToken({ name: name.trim(), scopes });
      setCreated(token);
      setName("mcp-client");
      tokens.reload();
    } catch (cause) {
      setCreateError(cause);
    } finally {
      setCreating(false);
    }
  }

  async function revokeToken(token: ApiTokenDto) {
    if (!window.confirm(`Revoke "${token.name}"? MCP clients using it will stop working immediately.`)) return;
    setRevoking(token.id);
    try {
      await api.revokeToken(token.id);
      tokens.reload();
    } finally {
      setRevoking(null);
    }
  }

  async function testConnection() {
    setTestState("testing");
    setTestDetail("");
    const token = getToken();
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "kaiju-ui", version: "0.2.0" },
          },
        }),
      });
      const text = await response.text();
      if (!response.ok) {
        setTestState("failed");
        setTestDetail(`HTTP ${response.status}: ${text.slice(0, 400)}`);
        return;
      }
      setTestState(text.includes('"result"') ? "ok" : "failed");
      setTestDetail(text.slice(0, 400) || "Empty response");
    } catch (cause) {
      setTestState("failed");
      setTestDetail(errorMessage(cause));
    }
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="Agent access"
        title="MCP"
        description="Connect Claude, Cursor or any Streamable HTTP MCP client to kaiju. Tokens are project-scoped and can be revoked at any time."
        actions={
          <Button
            variant="primary"
            icon={<Icon name="code" size={14} />}
            onClick={() => void testConnection()}
            loading={testState === "testing"}
          >
            Test connection
          </Button>
        }
      />

      {info.error !== null && <ErrorState error={info.error} onRetry={info.reload} />}
      {tokens.error !== null && <ErrorState error={tokens.error} onRetry={tokens.reload} />}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
        <Panel
          title="Connection"
          subtitle="Stateless Streamable HTTP. Every request carries a bearer token; no MCP session is stored."
        >
          {info.loading && !info.data ? (
            <LoadingBlock rows={4} />
          ) : (
            <div className="space-y-4">
              <div className="rounded-xl border border-white/10 bg-slate-950/50 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500">Endpoint</p>
                    <p className="mt-1 break-all font-mono text-sm text-slate-100">{endpoint}</p>
                  </div>
                  <CopyButton value={endpoint} label="Copy URL" />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Badge tone="good">Streamable HTTP</Badge>
                  <Badge tone="neutral">{info.data?.transport ?? "streamable-http"}</Badge>
                  <Badge tone="info">Bearer token</Badge>
                  <Badge tone="neutral">stateless</Badge>
                </div>
              </div>

              <div className="rounded-xl border border-white/10 bg-slate-950/50 p-4">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-slate-100">Claude Code</h3>
                  <CopyButton value={claudeCommand} />
                </div>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-black/40 p-3 font-mono text-[11px] leading-relaxed text-slate-300">
                  {claudeCommand}
                </pre>
              </div>

              <div className="rounded-xl border border-white/10 bg-slate-950/50 p-4">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-slate-100">Client JSON</h3>
                  <CopyButton value={clientConfig} />
                </div>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-black/40 p-3 font-mono text-[11px] leading-relaxed text-slate-300">
                  {clientConfig}
                </pre>
              </div>

              {testState !== "idle" && (
                <div
                  className={
                    testState === "ok"
                      ? "rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200"
                      : testState === "failed"
                        ? "rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200"
                        : "rounded-xl border border-white/10 bg-white/5 p-3 text-xs text-slate-300"
                  }
                  role="status"
                >
                  <p className="font-semibold">
                    {testState === "testing" ? "Testing…" : testState === "ok" ? "MCP handshake succeeded" : "MCP handshake failed"}
                  </p>
                  {testDetail && <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-[11px] opacity-80">{testDetail}</pre>}
                </div>
              )}

              {info.data && (
                <p className="text-xs leading-relaxed text-slate-400">{info.data.instructions}</p>
              )}
            </div>
          )}
        </Panel>

        <Panel
          title="Access tokens"
          subtitle="Create one token per client. The token value is shown once; revoke a token to disconnect that client."
        >
          {canCreate && (
            <div className="mb-4 rounded-xl border border-white/10 bg-slate-950/50 p-4">
              <FormError>{createError ? <p>{errorMessage(createError)}</p> : null}</FormError>
              <div className="mt-3 grid gap-3">
                <Field label="Token name" htmlFor="mcp-token-name">
                  <Input
                    id="mcp-token-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="mcp-client"
                  />
                </Field>
                <div>
                  <p className="field-label">Scopes</p>
                  <div className="mt-1 grid grid-cols-2 gap-2">
                    {ALL_SCOPES.map((scope) => (
                      <Checkbox
                        key={scope}
                        label={scope}
                        checked={scopes.includes(scope)}
                        onChange={(checked) => toggleScope(scope, checked)}
                      />
                    ))}
                  </div>
                  <p className="field-hint">MCP clients require the mcp scope. Include run to start tests from the client.</p>
                </div>
                <Button
                  variant="primary"
                  onClick={() => void createToken()}
                  loading={creating}
                  disabled={!name.trim() || scopes.length === 0}
                  icon={<Icon name="plus" size={14} />}
                >
                  Create token
                </Button>
              </div>
            </div>
          )}

          {tokens.loading && !tokens.data ? (
            <LoadingBlock rows={3} compact />
          ) : (tokens.data?.items.length ?? 0) === 0 ? (
            <p className="text-xs text-slate-400">No API tokens yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[520px] text-left text-xs">
                <thead className="text-[11px] uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-2 py-2 font-medium">Name</th>
                    <th className="px-2 py-2 font-medium">Scopes</th>
                    <th className="px-2 py-2 font-medium">Last used</th>
                    <th className="px-2 py-2 font-medium">State</th>
                    <th className="px-2 py-2 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {tokens.data?.items.map((token) => (
                    <tr key={token.id} className="text-slate-300">
                      <td className="px-2 py-2">
                        <p className="font-medium text-slate-100">{token.name}</p>
                        <p className="font-mono text-[10px] text-slate-500">{token.prefix}…</p>
                      </td>
                      <td className="px-2 py-2">
                        <div className="flex flex-wrap gap-1">
                          {token.scopes.map((scope) => (
                            <Badge key={scope} tone={scope === "mcp" ? "info" : "neutral"}>
                              {scope}
                            </Badge>
                          ))}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-slate-400">
                        {token.lastUsedAt ? formatDateTime(token.lastUsedAt) : "Never"}
                      </td>
                      <td className="px-2 py-2">
                        <Badge tone={token.revokedAt ? "bad" : "good"}>{token.revokedAt ? "revoked" : "active"}</Badge>
                      </td>
                      <td className="px-2 py-2 text-right">
                        {!token.revokedAt && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void revokeToken(token)}
                            loading={revoking === token.id}
                          >
                            Revoke
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <Panel
        title="Capabilities"
        subtitle={`${info.data?.toolCount ?? 0} tools and ${info.data?.resources.length ?? 0} resources exposed to connected clients.`}
        actions={
          <div className="relative">
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Filter tools…"
              className="w-56 pl-8"
              aria-label="Filter MCP tools"
            />
            <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 top-2 text-slate-500" />
          </div>
        }
      >
        {info.loading && !info.data ? (
          <LoadingBlock rows={6} />
        ) : visible.groups.length === 0 && visible.resources.length === 0 ? (
          <p className="text-xs text-slate-400">No capabilities match “{search}”.</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3">
            {visible.groups.map((group) => (
              <section key={group.id} className="rounded-xl border border-white/10 bg-slate-950/40 p-4">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-100">{group.label}</h3>
                  <span className="font-mono text-[10px] text-slate-500">{group.tools.length} tools</span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-500">{group.description}</p>
                <ul className="mt-3 space-y-2">
                  {group.tools.map((tool) => (
                    <li key={tool.name} className="rounded-lg border border-white/5 bg-black/20 p-2">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                        <span className="font-mono text-[11px] text-sky-300">{tool.name}</span>
                        <span className="text-[10px] text-slate-500">{tool.title}</span>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">{tool.description}</p>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}

        {visible.resources.length > 0 && (
          <div className="mt-4 rounded-xl border border-white/10 bg-slate-950/40 p-4">
            <h3 className="text-sm font-semibold text-slate-100">Resources</h3>
            <div className="mt-2 grid gap-2 md:grid-cols-2">
              {visible.resources.map((resource) => (
                <div key={resource.uri} className="rounded-lg border border-white/5 bg-black/20 p-2">
                  <p className="font-mono text-[11px] text-amber-300">{resource.uri}</p>
                  <p className="text-[11px] text-slate-400">{resource.description}</p>
                </div>
              ))}
            </div>
          </div>
        )}
      </Panel>

      <Modal
        open={created !== null}
        onClose={() => setCreated(null)}
        title="MCP token created"
        footer={<Button variant="primary" onClick={() => setCreated(null)}>Done</Button>}
      >
        {created && (
          <div className="space-y-3">
            <p className="text-sm text-slate-300">
              Copy this token now. It cannot be shown again. Add it to your MCP client’s Authorization header.
            </p>
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
              <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-amber-100">{created.token}</pre>
            </div>
            <div className="flex items-center gap-2">
              <CopyButton value={created.token} label="Copy token" />
              <span className="text-xs text-slate-500">{created.scopes.join(" · ")}</span>
            </div>
            <p className="text-xs text-slate-500">{created.note}</p>
          </div>
        )}
      </Modal>
    </div>
  );
}
