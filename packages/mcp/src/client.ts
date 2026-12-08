export class KaijuApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "KaijuApiError";
  }
}

export interface KaijuClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

/** Thin authenticated REST client used by every MCP tool handler. */
export class KaijuClient {
  private readonly baseUrl: string;

  constructor(private readonly options: KaijuClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 60_000);
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.options.token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      let payload: unknown = undefined;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = text;
        }
      }
      if (!response.ok) {
        const error = (payload as { error?: { code?: string; message?: string; details?: unknown } })?.error;
        const fallbackMessage =
          typeof payload === "string" && payload.trim()
            ? payload.trim().slice(0, 300)
            : `kaiju API returned ${response.status}`;
        throw new KaijuApiError(
          error?.message ?? fallbackMessage,
          response.status,
          error?.code ?? "api_error",
          error?.details,
        );
      }
      return payload as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  patch<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PATCH", path, body);
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }
}
