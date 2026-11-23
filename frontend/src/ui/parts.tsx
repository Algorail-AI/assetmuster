/**
 * Small shared pieces: chips that never rely on colour alone (R7), times shown as relative age
 * with the exact UTC instant on hover (R5), and the page states every screen uses.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, SessionExpired } from '../api.js';

export function Chip({
  tone,
  icon,
  title,
  children,
}: {
  tone: 'ok' | 'off' | 'warn' | 'accent';
  icon: 'check' | 'barred' | 'triangle' | 'dot';
  /** A longer explanation, shown on hover. */
  title?: string;
  children: ReactNode;
}) {
  return (
    <span className={`chip chip-${tone}`} {...(title ? { title } : {})}>
      <Icon name={icon} />
      {children}
    </span>
  );
}

export function Icon({ name }: { name: 'check' | 'barred' | 'triangle' | 'dot' }) {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      aria-hidden="true"
    >
      {name === 'check' && <path d="M5 12.5l4.5 4.5L19 7" />}
      {name === 'barred' && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M6 18L18 6" />
        </>
      )}
      {name === 'triangle' && (
        <>
          <path d="M12 4l8.5 15h-17z" />
          <path d="M12 10v4M12 16.5v.5" />
        </>
      )}
      {name === 'dot' && <circle cx="12" cy="12" r="4" fill="currentColor" />}
    </svg>
  );
}

/** "12 min ago", "3 d ago", or the date when older than a month. */
export function relativeAge(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((now - t) / 1000);
  if (s < 0) return 'just now';
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return iso.slice(0, 10);
}

export function Time({ iso }: { iso: string | undefined }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return <span className="muted">never</span>;
  return (
    <time dateTime={iso} title={iso}>
      {relativeAge(iso, now)}
    </time>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <div className="state" role="status" aria-live="polite">
      Loading {what}…
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

/** One place that turns any failure into words, including the request id to quote. */
export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof SessionExpired) {
    return (
      <div className="state" role="alert">
        <h2>Your session has ended</h2>
        <p>Sign in again to continue.</p>
      </div>
    );
  }
  if (error instanceof ApiError && error.status === 403) {
    return (
      <div className="state" role="alert">
        <h2>You do not have permission to see this</h2>
        <p>Your roles do not include this screen. An administrator can change your roles.</p>
      </div>
    );
  }
  if (error instanceof ApiError && error.status === 404) {
    return (
      <div className="state" role="alert">
        <h2>Not found</h2>
        <p>{error.message}</p>
      </div>
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="state state-error" role="alert">
      <h2>Something went wrong</h2>
      <p>{message}</p>
      {error instanceof ApiError && error.problems.length > 0 && <Problems error={error} />}
      {error instanceof ApiError && error.requestId && (
        <p className="caption">
          Request ID <code>{error.requestId}</code>. Quote it when reporting this.
        </p>
      )}
      {onRetry && (
        <button type="button" className="btn" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Problems({ error }: { error: ApiError }) {
  return (
    <ul className="problems">
      {error.problems.map((p, i) => (
        <li key={i}>
          {p.path && <code>{p.path}</code>} {p.message}
        </li>
      ))}
    </ul>
  );
}

/** An inline error beside a form: message, problems and request id, no page takeover. */
export function FormError({ error }: { error: unknown }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="form-error" role="alert">
      <strong>{message}</strong>
      {error instanceof ApiError && error.problems.length > 0 && <Problems error={error} />}
      {error instanceof ApiError && error.requestId && (
        <div className="caption">
          Request ID <code>{error.requestId}</code>
        </div>
      )}
    </div>
  );
}

/**
 * Load something once and on demand; the screens' one data-fetching shape. A change in `deps`
 * shows loading at once, so a screen never renders the previous address's data. The signal
 * fires when the load is no longer wanted (new deps, or the screen went away).
 */
export function useLoad<T>(load: (abandoned: AbortSignal) => Promise<T>, deps: unknown[] = []) {
  type State =
    { status: 'loading' } | { status: 'ok'; value: T } | { status: 'error'; error: unknown };
  const [tick, setTick] = useState(0);
  const key = JSON.stringify([tick, ...deps]);
  const [state, setState] = useState<{ key: string; state: State }>({
    key,
    state: { status: 'loading' },
  });
  useEffect(() => {
    let live = true;
    const unwanted = new AbortController();
    setState({ key, state: { status: 'loading' } });
    load(unwanted.signal).then(
      (value) => live && setState({ key, state: { status: 'ok', value } }),
      (error: unknown) => live && setState({ key, state: { status: 'error', error } }),
    );
    return () => {
      live = false;
      unwanted.abort();
    };
    // `load` is a fresh closure each render; `key` captures what it depends on.
  }, [key]);
  const current: State = state.key === key ? state.state : { status: 'loading' };
  return { state: current, reload: () => setTick((t) => t + 1) };
}
