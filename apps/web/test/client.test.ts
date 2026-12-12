import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, request, setToken, setUnauthorizedHandler } from "../src/shared/api/client";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.get(key) ?? null; }
  key(index: number) { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, value); }
}

interface FakeResponse {
  ok: boolean;
  status: number;
  statusText?: string;
  text: () => Promise<string>;
}

function jsonResponse(status: number, payload: unknown): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    text: async () => JSON.stringify(payload),
  };
}

function emptyResponse(status: number): FakeResponse {
  return { ok: status >= 200 && status < 300, status, text: async () => "" };
}

function stubFetch(response: FakeResponse | (() => Promise<never>)) {
  const mock = typeof response === "function"
    ? vi.fn(response)
    : vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("api client", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    setToken(null);
    setUnauthorizedHandler(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("logs in without an Authorization header", async () => {
    const fetchMock = stubFetch(jsonResponse(200, { user: { id: "u1" }, token: "jwt-token" }));
    const result = await api.login("operator@example.com", "secret");
    expect(result.token).toBe("jwt-token");

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/auth/login");
    expect(options.method).toBe("POST");
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(options.body).toBe(JSON.stringify({ email: "operator@example.com", password: "secret" }));
  });

  it("attaches the bearer token to authenticated requests", async () => {
    setToken("abc.def.ghi");
    const fetchMock = stubFetch(jsonResponse(200, { items: [] }));
    await request("/api/runs");
    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer abc.def.ghi");
  });

  it("authenticates plan validation used by the editor save flow", async () => {
    setToken("abc.def.ghi");
    const fetchMock = stubFetch(jsonResponse(200, { valid: true, issues: [] }));
    await api.validatePlan({ schemaVersion: 1, name: "x", groups: [] });
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/plans/validate");
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer abc.def.ghi");
  });

  it("serializes query parameters and drops empty values", async () => {
    const fetchMock = stubFetch(jsonResponse(200, { items: [], total: 0 }));
    await request("/api/runs", { query: { planId: "p1", status: undefined, limit: 50 } });
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/runs?planId=p1&limit=50");
  });

  it("loads the paginated plan table from the dedicated paged route", async () => {
    const fetchMock = stubFetch(
      jsonResponse(200, { items: [{ id: "plan-1", name: "Plan 1" }], total: 3, limit: 25, offset: 0 }),
    );

    const page = await api.listPlansPage({ limit: 25, offset: 0 });

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/plans/page?limit=25&offset=0");
    expect(page).toMatchObject({ total: 3, limit: 25, offset: 0 });
  });

  it("maps structured API errors into ApiError with issues", async () => {
    stubFetch(
      jsonResponse(400, {
        error: {
          code: "bad_request",
          message: "Plan failed schema validation",
          details: [{ path: "groups[0].vus", message: "Number must be greater than 0" }],
        },
      }),
    );

    await expect(request("/api/plans")).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "bad_request",
      message: "Plan failed schema validation",
      issues: [{ path: "groups[0].vus", message: "Number must be greater than 0" }],
    });

    try {
      await request("/api/plans");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).issues).toHaveLength(1);
    }
  });

  it("surfaces network failures as a typed ApiError", async () => {
    stubFetch(() => Promise.reject(new TypeError("fetch failed")));
    await expect(request("/api/runs")).rejects.toMatchObject({
      status: 0,
      code: "network_error",
    });
  });

  it("invokes the unauthorized handler for a rejected token", async () => {
    setToken("expired");
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    stubFetch(jsonResponse(401, { error: { code: "unauthorized", message: "Invalid token" } }));

    await expect(request("/api/me")).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not invoke the unauthorized handler for a failed login", async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    stubFetch(jsonResponse(401, { error: { code: "unauthorized", message: "Invalid email or password" } }));

    await expect(api.login("bad@example.com", "wrong")).rejects.toBeInstanceOf(ApiError);
    expect(handler).not.toHaveBeenCalled();
  });

  it("handles 204 responses without parsing a body", async () => {
    stubFetch(emptyResponse(204));
    await expect(request("/api/agents/claim", { method: "POST" })).resolves.toBeUndefined();
  });

  it("normalizes a null comparison payload", async () => {
    stubFetch(jsonResponse(200, { comparison: null }));
    await expect(api.getComparison("run-1")).resolves.toBeNull();
  });
});

describe("binary downloads", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    setToken("download-token");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("downloads with auth and extracts the filename", async () => {
    const blob = new Blob(["xlsx-bytes"]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name === "content-disposition" ? 'attachment; filename="kaiju-export.xlsx"' : null) },
      blob: async () => blob,
      text: async () => "",
    });
    vi.stubGlobal("fetch", fetchMock);

    const { downloadFile } = await import("../src/shared/api/client");
    const result = await downloadFile("/api/exports/job-1/download");
    expect(result.blob).toBe(blob);
    expect(result.filename).toBe("kaiju-export.xlsx");
    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((options.headers as Record<string, string>).Authorization).toBe("Bearer download-token");
  });

  it("maps a failed download into ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: "Not Found",
        headers: { get: () => null },
        text: async () => JSON.stringify({ error: { code: "not_found", message: "Export not found" } }),
      }),
    );
    const { downloadFile } = await import("../src/shared/api/client");
    await expect(downloadFile("/api/exports/missing/download")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
      message: "Export not found",
    });
  });
});
