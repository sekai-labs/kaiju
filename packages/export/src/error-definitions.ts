import type { ExportRunData } from "./types.js";

/**
 * Master error reference catalog, short per-sheet summaries, and calculation
 * methodology descriptions for the Endpoint Performance & Failure Breakdown table.
 */

export interface ErrorReferenceEntry {
  code: string;
  kind: "HTTP Status" | "k6 Error Code" | "Error Category";
  shortLabel: string;
  definition: string;
  commonCauses: string;
}

export const ERROR_REFERENCE_CATALOG: ErrorReferenceEntry[] = [
  // Success / Redirect / None
  {
    code: "none",
    kind: "Error Category",
    shortLabel: "No Failures",
    definition: "No failures were recorded for this scope during the measurement window.",
    commonCauses: "All requests completed within timeout and returned expected 2xx/3xx responses.",
  },
  {
    code: "200",
    kind: "HTTP Status",
    shortLabel: "OK",
    definition: "HTTP 200 OK — The request succeeded and the server returned the expected response.",
    commonCauses: "Normal successful request.",
  },
  {
    code: "201",
    kind: "HTTP Status",
    shortLabel: "Created",
    definition: "HTTP 201 Created — The request succeeded and created a new resource on the server.",
    commonCauses: "Normal successful POST/PUT creation.",
  },
  {
    code: "204",
    kind: "HTTP Status",
    shortLabel: "No Content",
    definition: "HTTP 204 No Content — The request succeeded with an intentionally empty response body.",
    commonCauses: "Normal successful DELETE or state-update request.",
  },
  {
    code: "301",
    kind: "HTTP Status",
    shortLabel: "Moved Permanently",
    definition: "HTTP 301 Moved Permanently — The requested resource has permanently moved to a new URL.",
    commonCauses: "Canonical URL redirect or HTTP-to-HTTPS redirect.",
  },
  {
    code: "302",
    kind: "HTTP Status",
    shortLabel: "Found (Redirect)",
    definition: "HTTP 302 Found — The requested resource is temporarily located at another URL.",
    commonCauses: "Temporary redirect or OAuth/login flow redirect.",
  },
  {
    code: "304",
    kind: "HTTP Status",
    shortLabel: "Not Modified",
    definition: "HTTP 304 Not Modified — The client's cached copy of the resource is still valid.",
    commonCauses: "Conditional GET with ETag / If-Modified-Since headers.",
  },

  // 4xx Client Errors
  {
    code: "400",
    kind: "HTTP Status",
    shortLabel: "Bad Request",
    definition: "HTTP 400 Bad Request — The server rejected the request due to malformed syntax, invalid parameters, or failed schema validation.",
    commonCauses: "Invalid JSON payload, missing required field, wrong query parameter type, or bad test data.",
  },
  {
    code: "401",
    kind: "HTTP Status",
    shortLabel: "Unauthorized",
    definition: "HTTP 401 Unauthorized — Authentication is required and has failed or not been provided.",
    commonCauses: "Missing Authorization header, expired JWT/API token, or invalid credentials.",
  },
  {
    code: "403",
    kind: "HTTP Status",
    shortLabel: "Forbidden",
    definition: "HTTP 403 Forbidden — The server understood the request and credentials, but the caller lacks permission.",
    commonCauses: "Insufficient RBAC role/scope, IP allowlist block, or WAF rule rejection.",
  },
  {
    code: "404",
    kind: "HTTP Status",
    shortLabel: "Not Found",
    definition: "HTTP 404 Not Found — The requested endpoint path or target resource ID does not exist on the server.",
    commonCauses: "Wrong endpoint URL/version, deleted test record, or unseeded database ID.",
  },
  {
    code: "405",
    kind: "HTTP Status",
    shortLabel: "Method Not Allowed",
    definition: "HTTP 405 Method Not Allowed — The HTTP method (GET, POST, PUT, DELETE) is not supported by this route.",
    commonCauses: "Plan step configured with wrong HTTP verb for the target endpoint.",
  },
  {
    code: "408",
    kind: "HTTP Status",
    shortLabel: "Request Timeout",
    definition: "HTTP 408 Request Timeout — The server timed out waiting for the client to finish sending the request.",
    commonCauses: "Slow client upload, network packet loss, or server read timeout under load.",
  },
  {
    code: "409",
    kind: "HTTP Status",
    shortLabel: "Conflict",
    definition: "HTTP 409 Conflict — The request could not be completed because of a conflict with the current state of the resource.",
    commonCauses: "Duplicate unique key/email, optimistic locking mismatch, or concurrent writes.",
  },
  {
    code: "413",
    kind: "HTTP Status",
    shortLabel: "Payload Too Large",
    definition: "HTTP 413 Payload Too Large — The request body exceeds the maximum size allowed by the server or proxy.",
    commonCauses: "Reverse proxy (Nginx/ALB) body size limit exceeded.",
  },
  {
    code: "415",
    kind: "HTTP Status",
    shortLabel: "Unsupported Media Type",
    definition: "HTTP 415 Unsupported Media Type — The server does not accept the Content-Type of the request body.",
    commonCauses: "Missing or incorrect Content-Type header (e.g. missing application/json).",
  },
  {
    code: "422",
    kind: "HTTP Status",
    shortLabel: "Unprocessable Entity",
    definition: "HTTP 422 Unprocessable Entity — Request syntax is valid, but semantic or business-rule validation failed.",
    commonCauses: "Validation rule failure (e.g. negative quantity, invalid date range, or state constraint).",
  },
  {
    code: "429",
    kind: "HTTP Status",
    shortLabel: "Too Many Requests (Rate Limited)",
    definition: "HTTP 429 Too Many Requests — The client exceeded the server's or API gateway's rate limit / quota.",
    commonCauses: "Benchmark RPS exceeded API rate limiter, WAF throttling, or per-token quota.",
  },

  // 5xx Server Errors
  {
    code: "500",
    kind: "HTTP Status",
    shortLabel: "Internal Server Error",
    definition: "HTTP 500 Internal Server Error — The server encountered an unexpected condition or unhandled exception.",
    commonCauses: "Application crash/exception, database connection pool exhaustion, or downstream failure.",
  },
  {
    code: "501",
    kind: "HTTP Status",
    shortLabel: "Not Implemented",
    definition: "HTTP 501 Not Implemented — The server does not support the functionality required to fulfill the request.",
    commonCauses: "Unimplemented endpoint or unsupported HTTP method at proxy/server.",
  },
  {
    code: "502",
    kind: "HTTP Status",
    shortLabel: "Bad Gateway",
    definition: "HTTP 502 Bad Gateway — A reverse proxy or load balancer received an invalid or empty response from an upstream server.",
    commonCauses: "Upstream app server crashed, restarted (OOM), or closed the connection prematurely.",
  },
  {
    code: "503",
    kind: "HTTP Status",
    shortLabel: "Service Unavailable",
    definition: "HTTP 503 Service Unavailable — The server is temporarily unable to handle the request due to overload or maintenance.",
    commonCauses: "Thread/worker saturation, circuit breaker open, queue full, or pod scaling lag.",
  },
  {
    code: "504",
    kind: "HTTP Status",
    shortLabel: "Gateway Timeout",
    definition: "HTTP 504 Gateway Timeout — A reverse proxy or load balancer did not receive a timely response from the upstream server.",
    commonCauses: "Slow backend query or upstream service stall exceeding proxy read timeout.",
  },

  // k6 Error Codes
  {
    code: "1050",
    kind: "k6 Error Code",
    shortLabel: "k6 Request Timeout (1050)",
    definition: "k6 error 1050 — The HTTP request exceeded the configured timeout threshold before a full response was received.",
    commonCauses: "Slow server processing, database locks, or overloaded backend exceeding timeoutSeconds.",
  },
  {
    code: "1100-1199",
    kind: "k6 Error Code",
    shortLabel: "k6 DNS Resolution Error (11xx)",
    definition: "k6 error 1100–1199 — DNS lookup failed for the target hostname.",
    commonCauses: "Invalid hostname, DNS server overload under high concurrency, or VPC/network misconfiguration.",
  },
  {
    code: "1200-1299",
    kind: "k6 Error Code",
    shortLabel: "k6 TCP Connection Error (12xx)",
    definition: "k6 error 1200–1299 — Failed to establish or maintain a TCP connection (connection refused, reset, or EOF).",
    commonCauses: "Target port closed, ephemeral port exhaustion, server backlog full, or keep-alive reset.",
  },
  {
    code: "1300-1399",
    kind: "k6 Error Code",
    shortLabel: "k6 TLS / SSL Error (13xx)",
    definition: "k6 error 1300–1399 — TLS/SSL handshake or certificate verification failed.",
    commonCauses: "Expired/self-signed certificate, TLS version mismatch, or load balancer TLS overload.",
  },
  {
    code: "1400-1499",
    kind: "k6 Error Code",
    shortLabel: "k6 HTTP Protocol Error (14xx)",
    definition: "k6 error 1400–1499 — HTTP/1.1, HTTP/2, or redirect handling failed at the protocol level.",
    commonCauses: "Malformed HTTP response headers, redirect loop, or HTTP/2 stream reset.",
  },
  {
    code: "1600-1699",
    kind: "k6 Error Code",
    shortLabel: "k6 Response Read Error (16xx)",
    definition: "k6 error 1600–1699 — Failed while reading or decompressing the HTTP response body.",
    commonCauses: "Server closed connection mid-response or corrupt gzip/chunked encoding.",
  },

  // Error Categories
  {
    code: "timeout",
    kind: "Error Category",
    shortLabel: "Request Timeout",
    definition: "Request exceeded the configured timeout threshold before receiving a complete response.",
    commonCauses: "Slow backend queries, lock contention, or saturated worker threads.",
  },
  {
    code: "transport",
    kind: "Error Category",
    shortLabel: "Transport / Network Error",
    definition: "Network or transport-layer failure before a valid HTTP response was received (status 0 with a transport error code).",
    commonCauses: "Connection refused, TCP reset, DNS failure, or TLS handshake failure.",
  },
  {
    code: "no-response",
    kind: "Error Category",
    shortLabel: "No Response (Status 0)",
    definition: "Server closed the connection or returned no HTTP status/response without a specific transport error code.",
    commonCauses: "Socket exhaustion, load balancer idle/drop timeout, or server process crash.",
  },
  {
    code: "auth",
    kind: "Error Category",
    shortLabel: "Auth / Blocked Request",
    definition: "Request was blocked or rejected by authentication, authorization, or URL-safety checks.",
    commonCauses: "Missing/invalid auth profile credentials or blocked target URL.",
  },
  {
    code: "rate_limit",
    kind: "Error Category",
    shortLabel: "Rate Limited",
    definition: "Request was throttled by the server or API gateway because traffic exceeded allowed rate quotas.",
    commonCauses: "Benchmark RPS exceeded API rate limiter or per-client quota.",
  },
  {
    code: "client_error",
    kind: "Error Category",
    shortLabel: "Client Error (4xx)",
    definition: "Client-side HTTP 4xx error — the server rejected the request due to invalid input, auth failure, or missing resource.",
    commonCauses: "Invalid request payload, expired token, missing resource, or rate limiting.",
  },
  {
    code: "server_error",
    kind: "Error Category",
    shortLabel: "Server Error (5xx)",
    definition: "Server-side HTTP 5xx error — the server failed to fulfill a valid request due to an internal or upstream failure.",
    commonCauses: "Unhandled server exception, overloaded backend, or gateway/upstream timeout.",
  },
  {
    code: "unattributed",
    kind: "Error Category",
    shortLabel: "Unattributed Failure",
    definition: "Failures counted in summary.failures whose exact status code was not present in the sampled error breakdown.",
    commonCauses: "Reconciled remainder when sampled error logs/status buckets are smaller than total failures.",
  },
];

const CATALOG_BY_CODE = new Map<string, ErrorReferenceEntry>(
  ERROR_REFERENCE_CATALOG.map((entry) => [entry.code.toLowerCase(), entry]),
);

const CATEGORY_ALIAS: Record<string, string> = {
  ok: "200",
  success: "200",
  "2xx": "200",
  redirect: "302",
  "3xx": "302",
  transport_error: "transport",
  network: "transport",
  no_response: "no-response",
  "4xx": "client_error",
  "5xx": "server_error",
  http_error: "server_error",
};

function resolveEntry(
  status: string | number | null | undefined,
  category: string | null | undefined,
  errorCode?: string | null,
): ErrorReferenceEntry | null {
  const codeTrimmed = errorCode?.trim();
  if (codeTrimmed && codeTrimmed !== "—") {
    if (codeTrimmed === "1050") return CATALOG_BY_CODE.get("1050") ?? null;
    const numeric = Number(codeTrimmed);
    if (Number.isFinite(numeric)) {
      if (numeric >= 1100 && numeric < 1200) return CATALOG_BY_CODE.get("1100-1199") ?? null;
      if (numeric >= 1200 && numeric < 1300) return CATALOG_BY_CODE.get("1200-1299") ?? null;
      if (numeric >= 1300 && numeric < 1400) return CATALOG_BY_CODE.get("1300-1399") ?? null;
      if (numeric >= 1400 && numeric < 1500) return CATALOG_BY_CODE.get("1400-1499") ?? null;
      if (numeric >= 1600 && numeric < 1700) return CATALOG_BY_CODE.get("1600-1699") ?? null;
    }
  }

  const statusStr = status === null || status === undefined ? "" : String(status).trim();
  if (statusStr && statusStr !== "0" && statusStr !== "—") {
    const byStatus = CATALOG_BY_CODE.get(statusStr.toLowerCase());
    if (byStatus) return byStatus;
  }

  const catKey = (category ?? "").trim().toLowerCase();
  const mapped = CATEGORY_ALIAS[catKey] ?? catKey;
  if (mapped) {
    const byCat = CATALOG_BY_CODE.get(mapped);
    if (byCat) return byCat;
  }

  const numericStatus = Number(statusStr);
  if (Number.isFinite(numericStatus)) {
    if (numericStatus >= 400 && numericStatus < 500) return CATALOG_BY_CODE.get("client_error") ?? null;
    if (numericStatus >= 500 && numericStatus < 600) return CATALOG_BY_CODE.get("server_error") ?? null;
  }
  return null;
}

export interface ShortErrorReference {
  /** Short, scannable label for per-run / error-sample sheets. */
  text: string;
  /** Matching code key in ERROR_REFERENCE_CATALOG, if any, for sheet linking. */
  refCode: string | null;
}

export function errorReferenceRowMap(): Map<string, number> {
  const map = new Map<string, number>();
  ERROR_REFERENCE_CATALOG.forEach((entry, index) => {
    map.set(entry.code.toLowerCase(), 3 + index);
  });
  return map;
}

/**
 * Returns a short, plain-English label for an error (without "see Error Reference"),
 * suitable for inline failure breakdowns.
 */
export function friendlyErrorLabel(
  status: string | number | null | undefined,
  category: string | null | undefined,
  errorCode?: string | null,
): string {
  const entry = resolveEntry(status, category, errorCode);
  const statusStr = status === null || status === undefined ? "" : String(status).trim();
  if (entry) {
    if (entry.kind === "HTTP Status" && statusStr && statusStr !== "0") {
      return `HTTP ${statusStr} (${entry.shortLabel})`;
    }
    return entry.shortLabel;
  }
  if (statusStr && statusStr !== "0") return `HTTP ${statusStr}`;
  return category?.trim() || "Unknown Error";
}

/**
 * Returns a concise error summary that points to the master "Error Reference" sheet.
 */
export function shortErrorSummary(
  status: string | number | null | undefined,
  category: string | null | undefined,
  errorCode?: string | null,
): ShortErrorReference {
  const entry = resolveEntry(status, category, errorCode);
  if (entry) {
    if (entry.code === "none") {
      return { text: "No failures (see Error Reference)", refCode: entry.code };
    }
    return { text: `${entry.shortLabel} (see Error Reference)`, refCode: entry.code };
  }
  const statusStr = status === null || status === undefined ? "" : String(status).trim();
  const label = statusStr && statusStr !== "0" ? `Error ${statusStr}` : category || "Unclassified error";
  return { text: `${label} (see Error Reference)`, refCode: null };
}

/**
 * Returns the full plain-English error definition.
 */
export function describeError(
  status: string | number | null | undefined,
  category: string | null | undefined,
  errorCode?: string | null,
): string {
  const entry = resolveEntry(status, category, errorCode);
  if (entry) return entry.definition;
  return "Unclassified error recorded during the benchmark run.";
}

export interface CalculationGuideRow {
  metric: string;
  formula: string;
  description: string;
}

function stageLoadGuideRow(run?: ExportRunData): CalculationGuideRow {
  if (!run) {
    return {
      metric: "How This Test Load Worked (e.g., 50 VUs / 100 RPS)",
      formula: "Total test speed shared across all simulated users & endpoints",
      description:
        "Think of '50 VUs / 100 RPS' like a steady stream of 100 requests arriving every second, handled by a team of 50 simulated users. 100 req/s is the TOTAL speed across all endpoints combined — it does NOT mean each endpoint gets 100 req/s or each user sends 100 req/s.",
    };
  }
  const mode = run.run.mode;
  const vus = run.summary.overall.vus || (typeof run.run.cell?.vus === "number" ? run.run.cell.vus : 0);
  const rps = run.run.targetRps;

  if (mode === "constant-arrival-rate" || mode === "ramping-arrival-rate" || run.run.rateControlled) {
    const rpsText = rps !== null ? `${rps} requests/sec` : "the target speed";
    return {
      metric: `How This Test Load Worked (${mode})`,
      formula: `Steady pace: ${rpsText} total shared by up to ${vus} simulated users`,
      description: `Think of this like a steady stream of ${rpsText} arriving at the system every second, handled by up to ${vus} simulated users working together. Importantly, ${rpsText} is the TOTAL speed across the whole test and all endpoints combined — it does NOT mean each endpoint gets ${rpsText}, and it does NOT mean 1 user sends ${rpsText}. Each endpoint's "Observed req/s" is only its share of that total.`,
    };
  }
  if (mode === "constant-vus") {
    return {
      metric: "How This Test Load Worked (constant-vus)",
      formula: `${vus} simulated users repeating requests back-to-back`,
      description: `Think of this like ${vus} people using the app at the same time: as soon as one person gets an answer, they immediately send the next request. There is no fixed "requests per second" speed limit — when the server is fast, Observed req/s goes up; when the server is slow, Observed req/s drops.`,
    };
  }
  if (mode === "per-vu-iterations") {
    return {
      metric: "How This Test Load Worked (per-vu-iterations)",
      formula: `${vus} simulated users, each finishing a fixed checklist`,
      description: `Think of this like ${vus} people each given their own checklist of tasks to finish from start to end. There is no fixed "requests per second" target — each person works as fast as the server can reply until their checklist is done.`,
    };
  }
  if (mode === "shared-iterations") {
    return {
      metric: "How This Test Load Worked (shared-iterations)",
      formula: `${vus} simulated users sharing one total task queue`,
      description: `Think of this like ${vus} people pulling tasks from one shared queue until all tasks are finished. There is no fixed "requests per second" target — total speed depends on how quickly the server responds.`,
    };
  }
  return {
    metric: `How This Test Load Worked (${mode})`,
    formula: `${vus} simulated users${rps !== null ? ` / ${rps} requests/sec total` : ""}`,
    description: `This test ran in '${mode}' mode with ${vus} simulated users${rps !== null ? ` targeting ${rps} requests/sec in total` : ""}. Those numbers apply to the whole test across all endpoints combined, not per endpoint or per single user.`,
  };
}

/**
 * Detailed calculation methodology for every column in the
 * ENDPOINT PERFORMANCE & FAILURE BREAKDOWN table, tailored to the stage's execution mode.
 */
export function endpointCalculationGuide(run?: ExportRunData): CalculationGuideRow[] {
  return [stageLoadGuideRow(run), ...BASE_ENDPOINT_CALCULATION_GUIDE];
}

const BASE_ENDPOINT_CALCULATION_GUIDE: CalculationGuideRow[] = [
  {
    metric: "Method / Endpoint / Description",
    formula: "Plan step metadata (fallback: stepId)",
    description:
      "Populated from the test plan's step definition (HTTP method, URL path with secrets redacted, and human-readable step name). Falls back to the raw stepId if metadata is absent.",
  },
  {
    metric: "Requests",
    formula: "Count of HTTP requests in measurement windows",
    description:
      "Total HTTP requests completed for this endpoint during the active measurement phase. Requests executed during the warm-up period are excluded so cold-start effects do not skew results.",
  },
  {
    metric: "Successes",
    formula: "max(0, Requests - Failures)",
    description:
      "Total requests that completed without being counted as a failure (typically HTTP 2xx/3xx responses that did not fail checks or time out).",
  },
  {
    metric: "Failures",
    formula: "Count of failed requests (non-2xx/3xx, timeouts, transport errors)",
    description:
      "Total requests for this endpoint that failed due to HTTP 4xx/5xx error statuses, request timeouts (k6 code 1050), transport/network errors (status 0), or failed response checks.",
  },
  {
    metric: "Failure %",
    formula: "Failures / Requests (displayed as 0.00%)",
    description:
      "Share of this endpoint's requests that failed. For example, 50 failures out of 1,000 requests = 5.00%. Returns 0.00% when Requests = 0.",
  },
  {
    metric: "Observed req/s",
    formula: "Requests / Measured Duration (s)",
    description:
      "Actual achieved throughput for this specific endpoint, calculated by dividing its Requests by the stage's measured duration in seconds (excluding warm-up). Because Target RPS is shared across all endpoints in the stage, the sum of all endpoints' Observed req/s equals the stage's Aggregate Observed req/s.",
  },
  {
    metric: "p50 ms / p95 ms / p99 ms",
    formula: "50th, 95th, and 99th percentiles from merged delta histograms",
    description:
      "Latency percentiles in milliseconds computed from k6 request-duration histograms across all 5-second windows and load-generator agents. p50 is the median; p95 means 95% of requests finished at or below this latency; p99 captures the worst 1% tail latency.",
  },
  {
    metric: "% of Total Failures",
    formula: "Endpoint Failures / Stage Total Failures",
    description:
      "This endpoint's contribution to all failures across the entire stage (0.00% if the stage had 0 failures). Helps identify which endpoint drives the majority of errors.",
  },
  {
    metric: "Status / Error Category Counts",
    formula: "Raw counts from summary.status (+ timeouts if not already listed)",
    description:
      "Lists every HTTP status code or non-HTTP error category observed for this endpoint along with its raw count and normalized category label (e.g., 200 (success), 500 (server_error), timeout (timeout)).",
  },
  {
    metric: "Failure Breakdown (% of Total)",
    formula: "Bucket Failures / Endpoint Total Failures (reconciled to Failures)",
    description:
      "Breaks down this endpoint's Failures by status/category as a percentage of that endpoint's total Failures. When sampled error statuses differ from summary.failures, counts are proportionally allocated (largest-remainder rounding) or marked 'unattributed' so percentages always sum to 100.00%.",
  },
];

export const ENDPOINT_CALCULATION_GUIDE: CalculationGuideRow[] = [
  stageLoadGuideRow(),
  ...BASE_ENDPOINT_CALCULATION_GUIDE,
];
