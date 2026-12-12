import { useMemo, useState, type KeyboardEvent } from "react";
import { api, errorMessage, getToken } from "../../../shared/api/client";
import type { ApiTokenDto, CreatedApiToken } from "../../../shared/api/types";
import { useAuth } from "../../../shared/auth/AuthContext";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, Button, Checkbox, Field, FormError, Input, LoadingBlock, Modal, Panel } from "../../../shared/components/ui";
import { CopyButton } from "../../../shared/components/CopyButton";
import { Icon } from "../../../shared/components/Icon";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";
import { classNames, formatDateTime } from "../../../shared/lib/format";
import { resolveHostUrl } from "../../agents/services/setup";

const ALL_SCOPES = ["read", "write", "run", "mcp"] as const;
type TokenScope = (typeof ALL_SCOPES)[number];

const TOKEN_ENV = "KAIJU_MCP_TOKEN";

type ProviderId = "omp" | "antigravity" | "opencode" | "claude" | "cursor" | "vscode" | "generic";

interface ProviderSpec {
  id: ProviderId;
  label: string;
  file: string;
  hint: string;
  build: (endpoint: string) => string;
  caveat?: string;
  source?: { label: string; href: string };
}

const prettyJson = (value: unknown) => JSON.stringify(value, null, 2);

export function buildOpenCodeConfig(endpoint: string): string {
  return prettyJson({
    $schema: "https://opencode.ai/config.json",
    mcp: {
      servers: {
        kaiju: {
          type: "remote",
          url: endpoint,
          oauth: false,
          headers: { Authorization: `Bearer {env:${TOKEN_ENV}}` },
        },
      },
    },
  });
}

const PROVIDERS: ProviderSpec[] = [
  {
    id: "omp",
    label: "OMP",
    file: ".omp/mcp.json",
    hint: "Project config. Use ~/.omp/agent/mcp.json for a user-wide server.",
    build: (endpoint) =>
      prettyJson({
        $schema:
          "https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/coding-agent/src/config/mcp-schema.json",
        mcpServers: {
          kaiju: {
            type: "http",
            url: endpoint,
            headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
          },
        },
      }),
    source: { label: "OMP MCP docs", href: "https://omp.sh/docs/mcp" },
  },
  {
    id: "antigravity",
    label: "Agy (Antigravity)",
    file: "mcp_config.json",
    hint: "Global ~/.gemini/config/mcp_config.json or workspace .agents/mcp_config.json.",
    build: (endpoint) =>
      prettyJson({
        mcpServers: {
          kaiju: {
            serverUrl: endpoint,
            headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
          },
        },
      }),
    caveat:
      "Remote shape per Antigravity docs. ${KAIJU_MCP_TOKEN} header expansion varies by app version — verify it resolves in your build; if not, use Antigravity's credential prompt or a local, uncommitted value.",
    source: { label: "Antigravity MCP docs", href: "https://antigravity.google/docs/mcp" },
  },
  {
    id: "opencode",
    label: "OpenCode",
    file: "opencode.jsonc",
    hint: "OpenCode V2 remote server under mcp.servers.",
    build: buildOpenCodeConfig,
    caveat: "V2 uses {env:NAME} substitution. oauth: false selects bearer-header auth instead of OAuth.",
    source: { label: "OpenCode MCP docs", href: "https://opencode.ai/docs/mcp-servers" },
  },
  {
    id: "claude",
    label: "Claude Code",
    file: "Terminal",
    hint: "Run from the project root; --scope project writes Claude Code project config.",
    build: (endpoint) =>
      `claude mcp add --transport http --scope project kaiju ${endpoint} \\\n  --header 'Authorization: Bearer \${${TOKEN_ENV}}'`,
    caveat:
      "Single quotes keep the placeholder literal for Claude Code's ${VAR} expansion, so a real token is not written into project config.",
    source: { label: "Claude Code MCP docs", href: "https://code.claude.com/docs/en/mcp" },
  },
  {
    id: "cursor",
    label: "Cursor",
    file: ".cursor/mcp.json",
    hint: "Project config. Use ~/.cursor/mcp.json for a global server.",
    build: (endpoint) =>
      prettyJson({
        mcpServers: {
          kaiju: {
            url: endpoint,
            headers: { Authorization: `Bearer \${env:${TOKEN_ENV}}` },
          },
        },
      }),
    caveat: "Cursor interpolates ${env:NAME} in url and headers.",
    source: { label: "Cursor MCP docs", href: "https://cursor.com/docs/mcp" },
  },
  {
    id: "vscode",
    label: "VS Code",
    file: ".mcp.json",
    hint: "Workspace-root Copilot config. Older builds use .vscode/mcp.json.",
    build: (endpoint) =>
      prettyJson({
        mcpServers: {
          kaiju: {
            type: "http",
            url: endpoint,
            headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
          },
        },
      }),
    caveat:
      "Current Copilot portable format uses mcpServers and ${NAME} references. Legacy .vscode/mcp.json uses servers plus ${input:...}.",
    source: {
      label: "VS Code MCP config reference",
      href: "https://code.visualstudio.com/docs/agents/reference/mcp-configuration",
    },
  },
  {
    id: "generic",
    label: "Generic remote",
    file: "client config",
    hint: "Standard mcpServers entry for any Streamable HTTP MCP client.",
    build: (endpoint) =>
      prettyJson({
        mcpServers: {
          kaiju: {
            type: "http",
            url: endpoint,
            headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
          },
        },
      }),
    caveat:
      "kaiju is stateless: every request carries the bearer token, and no MCP session is stored server-side.",
  },
];

function buildInstallPrompt(spec: ProviderSpec, endpoint: string): string {
  return `Install the kaiju MCP server in this project.

Client: ${spec.label}
Config file: ${spec.file}
Transport: Streamable HTTP
URL: ${endpoint}

Merge this server entry into the client's existing server map without removing other servers:
${spec.build(endpoint)}

Rules:
- Keep the bearer token as the ${TOKEN_ENV} environment placeholder. Never write a real token into a committed file.
- After writing the file, verify it parses and print the path you changed.
- Tell me the exact shell command that exports ${TOKEN_ENV} with my token for this client.

If this project uses a different MCP client than ${spec.label}, adapt the entry to that client's format and say which file you used.`;
}

function ProviderPanel({ spec, endpoint }: { spec: ProviderSpec; endpoint: string }) {
  const snippet = spec.build(endpoint);
  return (
    <div className="rounded-xl border border-white/10 bg-slate-950/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-slate-500">{spec.file}</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-400">{spec.hint}</p>
        </div>
        <CopyButton value={snippet} label="Copy config" />
      </div>
      {spec.caveat && (
        <p className="mt-2 rounded-lg border border-white/5 bg-white/[0.02] px-2.5 py-2 text-[11px] leading-relaxed text-slate-400">
          {spec.caveat}
        </p>
      )}
      <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/40 p-3 font-mono text-[11px] leading-relaxed text-slate-300">
        {snippet}
      </pre>
      {spec.source && (
        <a
          className="mt-2 inline-flex items-center gap-1 text-[11px]"
          href={spec.source.href}
          target="_blank"
          rel="noreferrer"
        >
          {spec.source.label}
          <Icon name="external" size={11} />
        </a>
      )}
    </div>
  );
}

export function McpPage({ embedded = false }: { embedded?: boolean }) {
  const { user } = useAuth();
  const canCreate = user?.role === "admin" || user?.role === "member";
  const info = useResource((signal) => api.getMcpInfo(signal), []);
  const tokens = useResource((signal) => api.listTokens(signal), []);
  const project = useResource((signal) => api.getProject(signal), []);
  const [provider, setProvider] = useState<ProviderId>("omp");
  const [search, setSearch] = useState("");
  const [name, setName] = useState("mcp-client");
  const [scopes, setScopes] = useState<TokenScope[]>(["read", "write", "run", "mcp"]);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const [lastCreated, setLastCreated] = useState<CreatedApiToken | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [testState, setTestState] = useState<"idle" | "testing" | "ok" | "failed">("idle");
  const [testDetail, setTestDetail] = useState("");

  const hostUrl = resolveHostUrl(project.data?.publicUrl, window.location.origin);
  let endpoint: string;
  try {
    endpoint = new URL("/mcp", hostUrl).toString();
  } catch {
    endpoint = new URL("/mcp", window.location.origin).toString();
  }
  // The handshake test must hit the origin this browser can reach, which may
  // differ from a configured public host behind a proxy.
  const testEndpoint = new URL("/mcp", window.location.origin).toString();
  const selectedSpec = PROVIDERS.find((candidate) => candidate.id === provider) ?? PROVIDERS[0];
  const installPrompt = buildInstallPrompt(selectedSpec, endpoint);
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
            `${group.label} ${group.description} ${tool.name} ${tool.title} ${tool.description}`
              .toLowerCase()
              .includes(query),
          ),
        }))
        .filter((group) => group.tools.length > 0),
      resources: sourceResources.filter((resource) =>
        `${resource.title} ${resource.uri} ${resource.description}`.toLowerCase().includes(query),
      ),
    };
  }, [info.data, search]);

  const totalTools =
    info.data?.toolCount ?? (info.data?.groups.reduce((total, group) => total + group.tools.length, 0) ?? 0);
  const visibleTools = visible.groups.reduce((total, group) => total + group.tools.length, 0);
  const searching = search.trim().length > 0;
  const visibleResources = visible.resources.length;

  function toggleScope(scope: TokenScope, checked: boolean) {
    setScopes((current) =>
      checked ? Array.from(new Set([...current, scope])) : current.filter((candidate) => candidate !== scope),
    );
  }

  function moveProviderTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number | null = null;
    if (event.key === "ArrowRight") next = (index + 1) % PROVIDERS.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + PROVIDERS.length) % PROVIDERS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = PROVIDERS.length - 1;
    if (next === null) return;
    event.preventDefault();
    const target = PROVIDERS[next];
    setProvider(target.id);
    document.getElementById(`mcp-tab-${target.id}`)?.focus();
  }

  async function createToken() {
    setCreating(true);
    setCreateError(null);
    try {
      const token = await api.createToken({ name: name.trim(), scopes });
      setCreated(token);
      setLastCreated(token);
      // Show the new row immediately; the refetch below replaces it with the
      // server row (same id) once it lands.
      tokens.setData((current) => ({
        items: [
          {
            id: token.id,
            name: token.name,
            prefix: token.token.slice(0, 12),
            scopes: token.scopes,
            createdAt: token.createdAt,
            lastUsedAt: null,
            revokedAt: null,
          },
          ...(current?.items ?? []).filter((item) => item.id !== token.id),
        ],
      }));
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
    setCreateError(null);
    try {
      await api.revokeToken(token.id);
      tokens.reload();
    } catch (cause) {
      setCreateError(cause);
    } finally {
      setRevoking(null);
    }
  }

  async function testConnection() {
    setTestState("testing");
    setTestDetail("");
    const token = getToken();
    try {
      const response = await fetch(testEndpoint, {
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
    <div className={embedded ? "space-y-4" : "page"}>
      {!embedded && (
        <PageHeader
          eyebrow="Settings · Agent access"
          title="MCP"
          description="Connect OMP, Antigravity, OpenCode, Claude Code, Cursor, VS Code, or any Streamable HTTP MCP client to kaiju. Tokens are project-scoped and can be revoked at any time."
        />
      )}

      {info.error !== null && <ErrorState error={info.error} onRetry={info.reload} />}
      {tokens.error !== null && <ErrorState error={tokens.error} onRetry={tokens.reload} />}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(320px,380px)]">
        <div className="flex min-w-0 flex-col gap-4">
          <Panel
            title="Connection"
            subtitle="Stateless Streamable HTTP. Every request carries a bearer token; no MCP session is stored."
            actions={
              <Button
                size="sm"
                variant="primary"
                icon={<Icon name="code" size={14} />}
                onClick={() => void testConnection()}
                loading={testState === "testing"}
              >
                Test connection
              </Button>
            }
          >
            <div className="space-y-3">
              {info.loading && !info.data ? (
                <LoadingBlock rows={4} />
              ) : (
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
                  <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
                    {project.data?.publicUrl ? (
                      <>
                        Host URL from project settings:{" "}
                        <span className="font-mono text-slate-400">{hostUrl}</span>
                      </>
                    ) : (
                      <>
                        Using this browser's origin. Set <span className="text-slate-300">Host URL</span> in Settings →
                        Project limits to pin generated configs to a public address.
                      </>
                    )}
                  </p>
                </div>
              )}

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
                    {testState === "testing"
                      ? "Testing…"
                      : testState === "ok"
                        ? "MCP handshake succeeded"
                        : "MCP handshake failed"}
                  </p>
                  {testDetail && (
                    <pre className="mt-1 whitespace-pre-wrap break-all font-mono text-[11px] opacity-80">
                      {testDetail}
                    </pre>
                  )}
                </div>
              )}

              {info.data && <p className="text-xs leading-relaxed text-slate-400">{info.data.instructions}</p>}
            </div>
          </Panel>

          <Panel
            title="Client setup"
            subtitle="Each snippet reads the token from an environment variable. A real token is never inserted into the config."
          >
            <div className="rounded-xl border border-amber-500/20 bg-amber-500/[0.04] p-3">
              <p className="text-xs font-semibold text-amber-200">
                Token placeholder <code className="font-mono">{TOKEN_ENV}</code>
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                Create a token in the Access tokens panel, then set it in the shell or environment that launches your MCP client.
              </p>
              <div className="mt-2 grid gap-1.5 md:grid-cols-2">
                <code className="overflow-x-auto rounded border border-white/5 bg-black/30 px-2 py-1 font-mono text-[10.5px] text-slate-300">
                  {`export ${TOKEN_ENV}="<paste-token>"`}
                </code>
                <code className="overflow-x-auto rounded border border-white/5 bg-black/30 px-2 py-1 font-mono text-[10.5px] text-slate-300">
                  {`$env:${TOKEN_ENV} = "<paste-token>"`}
                </code>
              </div>
            </div>

            <div
              className="mt-3 flex gap-1.5 overflow-x-auto pb-1"
              role="tablist"
              aria-label="MCP client"
            >
              {PROVIDERS.map((candidate, index) => (
                <button
                  key={candidate.id}
                  id={`mcp-tab-${candidate.id}`}
                  type="button"
                  role="tab"
                  aria-selected={provider === candidate.id}
                  aria-controls={`mcp-panel-${candidate.id}`}
                  tabIndex={provider === candidate.id ? 0 : -1}
                  onClick={() => setProvider(candidate.id)}
                  onKeyDown={(event) => moveProviderTab(event, index)}
                  className={classNames(
                    "shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                    provider === candidate.id
                      ? "border-amber-400/60 bg-amber-400/10 text-amber-200"
                      : "border-white/10 bg-white/[0.02] text-slate-400 hover:text-slate-200",
                  )}
                >
                  {candidate.label}
                </button>
              ))}
            </div>

            <div className="mt-3">
              {PROVIDERS.map((candidate) => (
                <div
                  key={candidate.id}
                  id={`mcp-panel-${candidate.id}`}
                  role="tabpanel"
                  aria-labelledby={`mcp-tab-${candidate.id}`}
                  hidden={provider !== candidate.id}
                >
                  <ProviderPanel spec={candidate} endpoint={endpoint} />
                </div>
              ))}
            </div>

            <div className="mt-3 rounded-xl border border-sky-500/20 bg-sky-500/[0.04] p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-sky-200">Install with your AI assistant</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    Copy this prompt into your coding agent. It writes the {selectedSpec.label} entry for{" "}
                    <span className="font-mono">{hostUrl}</span> and leaves the token as an environment
                    placeholder.
                  </p>
                </div>
                <CopyButton value={installPrompt} label="Copy prompt" />
              </div>
              <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/40 p-3 font-mono text-[11px] leading-relaxed text-slate-300">
                {installPrompt}
              </pre>
            </div>
          </Panel>
        </div>

        <Panel
          title="Access tokens"
          subtitle="Create one token per client. The value is shown once; revoke a token to disconnect that client."
        >
          {lastCreated && (
            <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-amber-100">Just created: {lastCreated.name}</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    Copy it now — the value is dropped when you leave this page.
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <CopyButton value={lastCreated.token} label="Copy token" />
                  <Button size="sm" variant="ghost" onClick={() => setLastCreated(null)}>
                    Dismiss
                  </Button>
                </div>
              </div>
              <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-black/40 p-2 font-mono text-[11px] text-amber-100">
                {lastCreated.token}
              </pre>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <code className="min-w-0 overflow-x-auto whitespace-pre rounded border border-white/5 bg-black/30 px-2 py-1 font-mono text-[10.5px] text-slate-300">
                  {`export ${TOKEN_ENV}="${lastCreated.token}"`}
                </code>
                <CopyButton
                  value={`export ${TOKEN_ENV}="${lastCreated.token}"`}
                  label="Copy export"
                />
              </div>
            </div>
          )}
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
                  <p className="field-hint">
                    MCP clients require the mcp scope. Add read for browsing, write for
                    mutations, and run to start or stop tests from the client.
                  </p>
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
            <ul className="space-y-2">
              {tokens.data?.items.map((token) => (
                <li key={token.id} className="rounded-lg border border-white/10 bg-slate-950/50 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-slate-100">{token.name}</p>
                      <p className="font-mono text-[10px] text-slate-500">{token.prefix}…</p>
                    </div>
                    <Badge tone={token.revokedAt ? "bad" : "good"}>{token.revokedAt ? "revoked" : "active"}</Badge>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {token.scopes.map((scope) => (
                      <Badge key={scope} tone={scope === "mcp" ? "info" : "neutral"}>
                        {scope}
                      </Badge>
                    ))}
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-[10px] text-slate-500">
                      {token.lastUsedAt ? `Used ${formatDateTime(token.lastUsedAt)}` : "Never used"}
                    </span>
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
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <Panel
        title="Capabilities"
        subtitle={`${visibleTools} of ${totalTools} tools visible · ${info.data?.groups.length ?? 0} groups · ${
          info.data?.resources.length ?? 0
        } resources`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-60">
              <Icon
                name="search"
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500"
              />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={`Search ${totalTools} tools…`}
                aria-label="Search MCP capabilities"
                style={{ paddingLeft: 30 }}
              />
            </div>
            {searching && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon name="x" size={13} />}
                aria-label="Clear capability search"
                title="Clear search"
                onClick={() => setSearch("")}
              />
            )}
          </div>
        }
      >
        {info.loading && !info.data ? (
          <LoadingBlock rows={6} />
        ) : visible.groups.length === 0 && visibleResources === 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>No capabilities match “{search}”.</span>
            <Button size="sm" variant="ghost" onClick={() => setSearch("")}>
              Clear search
            </Button>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 2xl:grid-cols-3">
              {visible.groups.map((group) => (
                <details
                  key={group.id}
                  open={searching ? true : undefined}
                  className="group rounded-xl border border-white/10 bg-slate-950/40"
                >
                  <summary className="flex cursor-pointer list-none items-start justify-between gap-3 p-3 [&::-webkit-details-marker]:hidden">
                    <div className="min-w-0">
                      <div className="flex items-baseline gap-2">
                        <h3 className="text-sm font-semibold text-slate-100">{group.label}</h3>
                        <span className="font-mono text-[10px] text-slate-500">{group.tools.length}</span>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">{group.description}</p>
                    </div>
                    <Icon
                      name="chevronRight"
                      size={14}
                      className="mt-1 shrink-0 text-slate-500 transition-transform group-open:rotate-90"
                    />
                  </summary>
                  <ul className="space-y-2 px-3 pb-3">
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
                </details>
              ))}
            </div>

            {visibleResources > 0 && (
              <details
                open={searching ? true : undefined}
                className="group mt-2 rounded-xl border border-white/10 bg-slate-950/40"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-3 [&::-webkit-details-marker]:hidden">
                  <div className="flex items-baseline gap-2">
                    <h3 className="text-sm font-semibold text-slate-100">Resources</h3>
                    <span className="font-mono text-[10px] text-slate-500">{visibleResources}</span>
                  </div>
                  <Icon
                    name="chevronRight"
                    size={14}
                    className="shrink-0 text-slate-500 transition-transform group-open:rotate-90"
                  />
                </summary>
                <div className="grid gap-2 px-3 pb-3 md:grid-cols-2">
                  {visible.resources.map((resource) => (
                    <div key={resource.uri} className="rounded-lg border border-white/5 bg-black/20 p-2">
                      <p className="font-mono text-[11px] text-amber-300">{resource.uri}</p>
                      <p className="text-[11px] text-slate-400">{resource.description}</p>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </>
        )}
      </Panel>

      <Modal
        open={created !== null}
        onClose={() => setCreated(null)}
        title="MCP token created"
        footer={
          <Button variant="primary" onClick={() => setCreated(null)}>
            Done
          </Button>
        }
      >
        {created && (
          <div className="space-y-3">
            <p className="text-sm text-slate-300">
              Copy this token now. It cannot be shown again. Set it as <code className="font-mono">{TOKEN_ENV}</code> in
              the environment that launches your MCP client.
            </p>
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
              <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-amber-100">
                {created.token}
              </pre>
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
