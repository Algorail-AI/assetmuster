/**
 * Screen addresses live in the URL fragment (`#/collectors`), so the static host needs no
 * rewrite rules and a copied link opens the same screen. The query string is reserved for the
 * sign-in callback, which Cognito returns to the site root. The inventory screen keeps its search
 * inside the fragment, after a `?` (`#/inventory/server?where=…`), still encoded.
 */
import { useEffect, useState } from 'react';

export type Route =
  | { screen: 'inventory'; assetType?: string; search?: string }
  | { screen: 'asset'; assetId: string }
  | { screen: 'review' }
  | { screen: 'review-item'; itemId: string }
  | { screen: 'sources' }
  | { screen: 'source'; sourceId: string }
  | { screen: 'source-new' }
  | { screen: 'collectors' }
  | { screen: 'schema' }
  | { screen: 'schema-activate' }
  | { screen: 'home' }
  | { screen: 'unknown'; path: string };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  if (path === '/' || path === '') return { screen: 'home' };
  if (path === '/inventory') return { screen: 'inventory' };
  const inv = /^\/inventory\/([^/?]+)(?:\?([\s\S]*))?$/.exec(path);
  const asset = /^\/assets\/([^/]+)$/.exec(path);
  try {
    if (inv)
      return {
        screen: 'inventory',
        assetType: decodeURIComponent(inv[1]!),
        ...(inv[2] ? { search: inv[2] } : {}),
      };
    if (asset) return { screen: 'asset', assetId: decodeURIComponent(asset[1]!) };
  } catch {
    return { screen: 'unknown', path };
  }
  if (path === '/review') return { screen: 'review' };
  const item = /^\/review\/([^/]+)$/.exec(path);
  if (item) {
    try {
      return { screen: 'review-item', itemId: decodeURIComponent(item[1]!) };
    } catch {
      return { screen: 'unknown', path };
    }
  }
  if (path === '/sources') return { screen: 'sources' };
  // Not under /sources/: "new" is a valid source id.
  if (path === '/add-source') return { screen: 'source-new' };
  const source = /^\/sources\/([^/]+)$/.exec(path);
  if (source) {
    try {
      return { screen: 'source', sourceId: decodeURIComponent(source[1]!) };
    } catch {
      return { screen: 'unknown', path };
    }
  }
  if (path === '/collectors') return { screen: 'collectors' };
  if (path === '/schema') return { screen: 'schema' };
  if (path === '/schema/activate') return { screen: 'schema-activate' };
  return { screen: 'unknown', path };
}

export function href(route: Route): string {
  switch (route.screen) {
    case 'inventory':
      if (!route.assetType) return '#/inventory';
      return `#/inventory/${encodeURIComponent(route.assetType)}${route.search ? `?${route.search}` : ''}`;
    case 'asset':
      return `#/assets/${encodeURIComponent(route.assetId)}`;
    case 'review-item':
      return `#/review/${encodeURIComponent(route.itemId)}`;
    case 'source':
      return `#/sources/${encodeURIComponent(route.sourceId)}`;
    case 'source-new':
      return '#/add-source';
    case 'schema-activate':
      return '#/schema/activate';
    case 'home':
      return '#/';
    case 'unknown':
      return `#${route.path}`;
    default:
      return `#/${route.screen}`;
  }
}

export function navigate(route: Route): void {
  window.location.hash = href(route);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
