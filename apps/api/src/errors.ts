import { z, type ZodError, type ZodTypeAny } from "zod";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function badRequest(message: string, details?: unknown): HttpError {
  return new HttpError(400, "bad_request", message, details);
}

export function unauthorized(message = "Authentication required"): HttpError {
  return new HttpError(401, "unauthorized", message);
}

export function forbidden(message = "Not allowed"): HttpError {
  return new HttpError(403, "forbidden", message);
}

export function notFound(message = "Not found"): HttpError {
  return new HttpError(404, "not_found", message);
}

export function conflict(message: string, details?: unknown): HttpError {
  return new HttpError(409, "conflict", message, details);
}

export function tooManyRequests(message: string): HttpError {
  return new HttpError(429, "rate_limited", message);
}

export function parseBody<S extends ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const error: ZodError = result.error;
  throw badRequest(
    "Request body failed validation",
    error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
      code: issue.code,
    })),
  );
}

const uuidSchema = z.string().uuid();

export function parseUuidParam(params: unknown, key = "id"): string {
  const raw = params && typeof params === "object" ? (params as Record<string, unknown>)[key] : undefined;
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) throw badRequest(`Invalid ${key} parameter`);
  return parsed.data;
}

export function parseBoundedInt(
  raw: string | null | undefined,
  fallback: number,
  min: number,
  max: number,
  name = "limit",
): number {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const parsed = z.coerce.number().int().min(min).max(max).safeParse(raw);
  if (!parsed.success) throw badRequest(`Invalid ${name} parameter`);
  return parsed.data;
}
