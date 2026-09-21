/**
 * Structured JSON logging. One line per event, always with the request id, never
 * with tokens or full observation payloads (attribute values may be sensitive).
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  child(fields: Record<string, unknown>): Logger;
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

const REDACT = /(token|secret|password|authorization|credential)/i;

const MAX_REDACT_DEPTH = 6;

/** Redact secret-like keys at any depth; deeper structures are truncated rather than logged. */
function redact(value: unknown, depth = 0): unknown {
  if (Array.isArray(value))
    return depth >= MAX_REDACT_DEPTH ? '[truncated]' : value.map((v) => redact(v, depth + 1));
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_REDACT_DEPTH) return '[truncated]';
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>))
    out[k] = REDACT.test(k) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

export function createLogger(
  base: Record<string, unknown> = {},
  write: (line: string) => void = (l) => process.stdout.write(l + '\n'),
): Logger {
  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>) => {
    write(
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        message,
        ...(redact(base) as Record<string, unknown>),
        ...((fields ? redact(fields) : {}) as Record<string, unknown>),
      }),
    );
  };
  return {
    child: (fields) => createLogger({ ...base, ...fields }, write),
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}
