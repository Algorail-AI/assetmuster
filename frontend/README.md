# frontend

The web interface (React + TypeScript), built by Vite into static files in `dist/`. It uses the
same documented API as everything else. No business logic and no authorization live in the
browser: the API decides, and the menu only hides what a role cannot use.

Before changing anything here, read:

- [`docs/design/web-ui.md`](../docs/design/web-ui.md): the UI contract. It lists every screen,
  the API that supplies it, the role that may act on it, and the phase that owns it.
- [`docs/design/prototype/`](../docs/design/prototype/): the design prototype and the design
  tokens that `src/styles.css` follows.
- [`docs/operations/web-interface.md`](../docs/operations/web-interface.md): how it is hosted,
  and how to run it locally.

## Layout

| Path | What it is |
|---|---|
| `src/main.tsx` | Start-up: loads `config.json`, finishes a sign-in callback, renders the app |
| `src/config.ts` | Reads and checks `config.json` (API, sign-in domain, web client id) |
| `src/auth/session.ts` | Sign-in: authorization code with PKCE, tokens in memory only, refresh, sign-out |
| `src/auth/roles.ts` | Roles from the token's groups, for the menu only |
| `src/api.ts` | The API client: bearer token, the API's error shape, retry once on 401 |
| `src/router.ts` | Screen addresses in the URL fragment (`#/collectors`) |
| `src/App.tsx` | Shell: sign-in screen, menu by role, theme, session-expiry banner |
| `src/pages/` | One file per screen: inventory, asset, review queue and item, sources, collectors, schema |
| `src/schemaDoc.ts` | Picks names and labels out of a schema document for display |
| `src/ui/parts.tsx` | Chips, times, page states, the data-loading hook |

## Commands

```bash
pnpm --filter @muster/frontend dev     # local server on http://localhost:5173
pnpm --filter @muster/frontend test    # unit and screen tests (jsdom), with coverage floors
make web                               # production build into dist/
```
