/**
 * Runtime settings. The deployment writes `config.json` next to `index.html`, so one build serves
 * every environment. Nothing in it is secret: the web client is a public client (no secret), and
 * the API and sign-in addresses are visible to anyone who opens the page.
 */
export interface WebConfig {
  /** The API's base URL, such as https://abc123.execute-api.example.com. No trailing slash. */
  apiUrl: string;
  /** The managed-login domain's base URL. No trailing slash. */
  signInUrl: string;
  /** The people pool's web app client id. */
  clientId: string;
  /** Shown to an administrator with new collector credentials: where collectors get tokens. */
  collectorTokenUrl?: string;
  /** The OAuth scope collectors request. */
  ingestScope?: string;
}

function httpsUrl(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`config.json: ${name} is missing`);
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`config.json: ${name} is not a URL`);
  }
  const local = u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new Error(`config.json: ${name} must use https`);
  if (u.username || u.password || u.search || u.hash)
    throw new Error(`config.json: ${name} may not carry credentials, a query or a fragment`);
  return value.replace(/\/+$/, '');
}

export function parseConfig(raw: unknown): WebConfig {
  if (typeof raw !== 'object' || raw === null) throw new Error('config.json is not an object');
  const r = raw as Record<string, unknown>;
  if (typeof r.clientId !== 'string' || !/^[A-Za-z0-9_+-]{1,128}$/.test(r.clientId))
    throw new Error('config.json: clientId is missing or malformed');
  return {
    apiUrl: httpsUrl(r.apiUrl, 'apiUrl'),
    signInUrl: httpsUrl(r.signInUrl, 'signInUrl'),
    clientId: r.clientId,
    ...(r.collectorTokenUrl === undefined
      ? {}
      : { collectorTokenUrl: httpsUrl(r.collectorTokenUrl, 'collectorTokenUrl') }),
    ...(typeof r.ingestScope === 'string' && /^[\x21-\x7e]{1,256}$/.test(r.ingestScope)
      ? { ingestScope: r.ingestScope }
      : {}),
  };
}

export async function loadConfig(fetchFn: typeof fetch = fetch): Promise<WebConfig> {
  const res = await fetchFn('/config.json', { cache: 'no-store' });
  if (!res.ok) throw new Error(`config.json could not be loaded (HTTP ${res.status})`);
  return parseConfig(await res.json());
}
