/** Public catalog types produced by the OpenAPI importer. These are transport-neutral. */

export type OpenApiParameterLocation = "path" | "query" | "header" | "cookie";

export interface OpenApiParameter {
  name: string;
  in: OpenApiParameterLocation;
  required: boolean;
  schema: unknown;
  example?: unknown;
}

export interface OpenApiRequestBody {
  contentType: string;
  schema: unknown;
  example?: unknown;
}

export interface OpenApiResponse {
  status: string;
  description?: string;
  contentType?: string;
  schema?: unknown;
}

export interface OpenApiEndpoint {
  id: string;
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  tags: string[];
  parameters: OpenApiParameter[];
  requestBody?: OpenApiRequestBody;
  responses: OpenApiResponse[];
  security: string[][];
}

export interface OpenApiServer {
  url: string;
  description?: string;
}

export interface OpenApiCatalog {
  title: string;
  version: string;
  specVersion: string;
  baseUrl?: string;
  servers: OpenApiServer[];
  securitySchemes: Record<string, unknown>;
  endpoints: OpenApiEndpoint[];
}

export interface ImportOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowPrivateHosts?: boolean;
  maxEndpoints?: number;
}
