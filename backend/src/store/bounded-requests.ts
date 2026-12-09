/**
 * Per-attempt bounds for an AWS client's requests, shared by the processing sweeps and the read
 * and export function. `requestTimeout` stops counting once the response headers arrive, so
 * `socketTimeout` (under 6 seconds, which the handler registers on the socket at once and keeps
 * until the request closes) covers a response body that stalls. Without `throwOnRequestTimeout`
 * the handler would only log a warning.
 */
export const BOUNDED_REQUESTS = {
  connectionTimeout: 3_000,
  requestTimeout: 10_000,
  socketTimeout: 5_000,
  throwOnRequestTimeout: true,
} as const;
