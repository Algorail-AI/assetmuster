/**
 * The application shell: sign-in, the navigation filtered by role (a courtesy; the API decides),
 * the theme switch, and the screen for the current address.
 */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Api } from './api.js';
import { SessionExpired } from './api.js';
import { canSee, identityFrom, primaryRole, type Identity, type Screen } from './auth/roles.js';
import type { Session } from './auth/session.js';
import type { WebConfig } from './config.js';
import { AssetPage } from './pages/Asset.js';
import { CollectorsPage } from './pages/Collectors.js';
import { InventoryPage } from './pages/Inventory.js';
import { ReviewItemPage } from './pages/ReviewItem.js';
import { ReviewQueuePage } from './pages/ReviewQueue.js';
import { SchemaActivatePage } from './pages/SchemaActivate.js';
import { SchemaPage } from './pages/Schema.js';
import { SourceEditPage } from './pages/SourceEdit.js';
import { SourcesPage } from './pages/Sources.js';
import { href, useRoute, type Route } from './router.js';
import { ErrorBox } from './ui/parts.js';

export interface AppServices {
  config: WebConfig;
  session: Session;
  api: Api;
}

interface AppContextValue extends AppServices {
  identity: Identity;
  /** Call when an API call reports that the session has ended. */
  expired: () => void;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp outside the signed-in application');
  return value;
}

/**
 * Turn a failed call into the right page state, and notice when the session has ended so the
 * shell can offer sign-in.
 */
export function useFailure() {
  const { expired } = useApp();
  return useCallback(
    (error: unknown) => {
      if (error instanceof SessionExpired) expired();
      return error;
    },
    [expired],
  );
}

type Phase =
  | { kind: 'starting' }
  | { kind: 'signed-out'; message?: string }
  | { kind: 'signed-in'; identity: Identity }
  | { kind: 'expired'; identity: Identity };

export function App({ services, signInError }: { services: AppServices; signInError?: string }) {
  const { session } = services;
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });

  useEffect(() => {
    let live = true;
    void session.accessToken().then((token) => {
      if (!live) return;
      setPhase(
        token
          ? { kind: 'signed-in', identity: identityFrom(token) }
          : { kind: 'signed-out', ...(signInError ? { message: signInError } : {}) },
      );
    });
    return () => {
      live = false;
    };
  }, [session, signInError]);

  const expired = useCallback(() => {
    setPhase((p) => (p.kind === 'signed-in' ? { kind: 'expired', identity: p.identity } : p));
  }, []);

  if (phase.kind === 'starting') {
    return (
      <div className="state" role="status">
        Starting…
      </div>
    );
  }
  if (phase.kind === 'signed-out') {
    return (
      <SignIn message={phase.message} onSignIn={() => void session.signIn(window.location.hash)} />
    );
  }
  return (
    <AppContext.Provider value={{ ...services, identity: phase.identity, expired }}>
      <Shell expired={phase.kind === 'expired'} />
    </AppContext.Provider>
  );
}

function SignIn({ message, onSignIn }: { message?: string; onSignIn: () => void }) {
  return (
    <main className="signin">
      <div className="signin-card">
        <div className="brand">Muster</div>
        <p className="muted">Asset inventory</p>
        <h1>Sign in</h1>
        {message && (
          <div className="form-error" role="alert">
            {message}
          </div>
        )}
        <button type="button" className="btn btn-primary btn-wide" onClick={onSignIn}>
          Sign in
        </button>
        <p className="caption">
          Your role comes from your account&apos;s groups. If a page is missing from your
          navigation, your role does not include it.
        </p>
      </div>
    </main>
  );
}

const NAV: { screen: Screen; label: string; route: Route }[] = [
  { screen: 'inventory', label: 'Inventory', route: { screen: 'inventory' } },
  { screen: 'review', label: 'Review queue', route: { screen: 'review' } },
  { screen: 'sources', label: 'Sources', route: { screen: 'sources' } },
  { screen: 'collectors', label: 'Collectors', route: { screen: 'collectors' } },
  { screen: 'schema', label: 'Schema', route: { screen: 'schema' } },
];

function navScreen(route: Route): Screen | undefined {
  switch (route.screen) {
    case 'inventory':
    case 'asset':
      return 'inventory';
    case 'review':
    case 'review-item':
      return 'review';
    case 'sources':
    case 'source':
    case 'source-new':
      return 'sources';
    case 'collectors':
      return 'collectors';
    case 'schema':
    case 'schema-activate':
      return 'schema';
    default:
      return undefined;
  }
}

function Shell({ expired }: { expired: boolean }) {
  const { identity, session } = useApp();
  const route = useRoute();
  const visible = NAV.filter((n) => canSee(identity, n.screen));
  const current = navScreen(route);

  // The site root opens the first screen this role can see.
  useEffect(() => {
    if (route.screen === 'home' && visible[0]) window.location.replace(href(visible[0].route));
  }, [route.screen, visible]);

  return (
    <div className="shell">
      <a className="skip" href="#main-content" onClick={(e) => skipTo(e)}>
        Skip to content
      </a>
      <nav className="rail" aria-label="Main">
        <div className="brand">Muster</div>
        <ul>
          {visible.map((n) => (
            <li key={n.screen}>
              <a href={href(n.route)} aria-current={current === n.screen ? 'page' : undefined}>
                {n.label}
              </a>
            </li>
          ))}
        </ul>
        <div className="rail-foot">
          <div className="caption">
            {identity.username && <div className="mono">{identity.username}</div>}
            Role: <strong>{primaryRole(identity)}</strong>
          </div>
          <ThemeSwitch />
          <button type="button" className="btn btn-small" onClick={() => void session.signOut()}>
            Sign out
          </button>
        </div>
      </nav>
      <main id="main-content" className="content" tabIndex={-1}>
        {expired && (
          <div className="banner" role="alert">
            <strong>Your session has ended.</strong> Sign in again to keep working.
            <button
              type="button"
              className="btn btn-small"
              onClick={() => void session.signIn(window.location.hash)}
            >
              Sign in again
            </button>
          </div>
        )}
        {visible.length === 0 ? (
          <ErrorBox
            error={
              new Error(
                'Your account has no Muster role. Ask an administrator to add you to a group.',
              )
            }
          />
        ) : (
          <Screen route={route} />
        )}
      </main>
    </div>
  );
}

function skipTo(e: React.MouseEvent) {
  // The fragment holds the screen address, so move focus instead of following the link.
  e.preventDefault();
  document.getElementById('main-content')?.focus();
}

function Guard({ screen, children }: { screen: Screen; children: ReactNode }) {
  const { identity } = useApp();
  if (!canSee(identity, screen)) {
    return (
      <div className="state" role="alert">
        <h2>You do not have permission to see this</h2>
        <p>Your roles do not include this screen. An administrator can change your roles.</p>
      </div>
    );
  }
  return <>{children}</>;
}

function Screen({ route }: { route: Route }) {
  switch (route.screen) {
    case 'inventory':
      return (
        <Guard screen="inventory">
          <InventoryPage
            {...(route.assetType ? { assetType: route.assetType } : {})}
            {...(route.search ? { search: route.search } : {})}
          />
        </Guard>
      );
    case 'asset':
      return (
        <Guard screen="inventory">
          <AssetPage assetId={route.assetId} />
        </Guard>
      );
    case 'review':
      return (
        <Guard screen="review">
          <ReviewQueuePage />
        </Guard>
      );
    case 'review-item':
      return (
        <Guard screen="review">
          <ReviewItemPage itemId={route.itemId} />
        </Guard>
      );
    case 'sources':
      return (
        <Guard screen="sources">
          <SourcesPage />
        </Guard>
      );
    case 'source':
      return (
        <Guard screen="sources">
          <SourceEditPage sourceId={route.sourceId} />
        </Guard>
      );
    case 'source-new':
      return (
        <Guard screen="sources">
          <SourceEditPage />
        </Guard>
      );
    case 'collectors':
      return (
        <Guard screen="collectors">
          <CollectorsPage />
        </Guard>
      );
    case 'schema':
      return (
        <Guard screen="schema">
          <SchemaPage />
        </Guard>
      );
    case 'schema-activate':
      return (
        <Guard screen="schema">
          <SchemaActivatePage />
        </Guard>
      );
    case 'home':
      return null;
    default:
      return (
        <div className="state" role="alert">
          <h2>Not found</h2>
          <p>There is no screen at this address.</p>
        </div>
      );
  }
}

const THEME_KEY = 'muster.theme';

function ThemeSwitch() {
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>(() => {
    const saved = readTheme();
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  });
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    try {
      if (theme === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Storage may be unavailable (private window); the choice then lasts for this page only.
    }
  }, [theme]);
  return (
    <label className="caption theme">
      Theme{' '}
      <select value={theme} onChange={(e) => setTheme(e.target.value as typeof theme)}>
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}

function readTheme(): string | null {
  try {
    return localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}
