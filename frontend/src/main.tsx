import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { Api } from './api.js';
import { addressAfterSignIn, Session, startSession } from './auth/session.js';
import { loadConfig } from './config.js';
import './styles.css';

const root = createRoot(document.getElementById('root')!);

loadConfig().then(
  async (config) => {
    const session = new Session(config, window.location.origin, {
      fetch: (...a) => fetch(...a),
      crypto: window.crypto,
      storage: window.sessionStorage,
      now: () => Date.now(),
      navigate: (url) => window.location.assign(url),
    });
    const api = new Api(config.apiUrl, session);
    // Finish a sign-in callback once, before rendering, then drop ?code=…&state=… from the
    // address bar and history, keeping the screen in the fragment.
    const started = await startSession(session, window.location.search);
    const signInError = started.error;
    if (window.location.search || started.returnTo) {
      window.history.replaceState(
        null,
        '',
        addressAfterSignIn(window.location.pathname, started.returnTo, window.location.hash),
      );
    }
    root.render(
      <StrictMode>
        <App services={{ config, session, api }} {...(signInError ? { signInError } : {})} />
      </StrictMode>,
    );
  },
  (err: unknown) => {
    root.render(
      <div className="state" role="alert">
        <h1>Muster could not start</h1>
        <p>{(err as Error).message}</p>
      </div>,
    );
  },
);
