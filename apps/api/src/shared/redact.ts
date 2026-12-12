const KAIJU_TOKEN_PATTERN = /\b(agent|kaiju)_[A-Za-z0-9._-]{4,}/g;
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const URL_CREDENTIALS_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const HEADER_SECRET_PATTERN =
  /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*([^\r\n;]+)/gi;
const KV_SECRET_PATTERN =
  /\b(password|passwd|secret|api_key|apikey|access_token|refresh_token|client_secret)\s*([=:])\s*("[^"]*"|'[^']*'|[^\s,&;]+)/gi;

/** Redact tokens, authorization headers, cookies, URL credentials, and secret key-value pairs from log lines. */
export function redactLogMessage(input: string): string {
  return input
    .replace(KAIJU_TOKEN_PATTERN, "$1_***")
    .replace(BEARER_PATTERN, "$1 ***")
    .replace(URL_CREDENTIALS_PATTERN, "$1***:***@")
    .replace(HEADER_SECRET_PATTERN, "$1: ***")
    .replace(KV_SECRET_PATTERN, "$1$2***");
}
