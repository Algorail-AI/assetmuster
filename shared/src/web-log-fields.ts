/**
 * The fields each web access-log record keeps (CloudFront standard logging, version 2). The web
 * stack configures the delivery with this list, and the custom resource that makes the delivery
 * refuses any field outside it, so a hand-made or forged request cannot add one back.
 *
 * Left out: the query string, which carries the sign-in callback's one-time code and state; the
 * referrer and cookies; and four field-level-encryption and range fields Muster never uses.
 * AWS's template for this log type marks no field mandatory (checked on the dev account).
 * scripts/check-web-logs.sh holds the same lists; a test keeps them equal.
 */
export const WEB_LOG_FIELDS = [
  'date',
  'time',
  'x-edge-location',
  'c-country',
  'c-ip',
  'c-port',
  'x-forwarded-for',
  'cs(User-Agent)',
  'cs-method',
  'cs(Host)',
  'x-host-header',
  'cs-uri-stem',
  'cs-protocol',
  'cs-protocol-version',
  'cs-bytes',
  'ssl-protocol',
  'ssl-cipher',
  'sc-status',
  'sc-bytes',
  'sc-content-type',
  'sc-content-len',
  'x-edge-result-type',
  'x-edge-response-result-type',
  'x-edge-detailed-result-type',
  'x-edge-request-id',
  'cache-behavior-path-pattern',
  'time-taken',
  'time-to-first-byte',
] as const;

/** Fields CloudFront offers that the records must never carry. */
export const WEB_LOG_LEFT_OUT = [
  'cs-uri-query',
  'cs(Referer)',
  'cs(Cookie)',
  'fle-status',
  'fle-encrypted-fields',
  'sc-range-start',
  'sc-range-end',
] as const;
